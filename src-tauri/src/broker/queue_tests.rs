//! The queue view's numbers, against responses captured from a local Pulsar 4.2.4:
//! - `orders` (`public/penguin-final-queue/orders`, 3 partitions; `refund-worker` consumed 20 of 30, `audit-sink`
//!   none, nobody attached);
//! - `demo` (the demo topic under live traffic: Shared subscriptions with one consumer each, one publisher per
//!   partition, rates in and out);
//! - `readers` (a Reader that never acknowledges and `__compaction`, next to a real subscription);
//! - `gap3` (a partition Pulsar left out of both answers);
//! - `key-shared` (a plain topic: one slow key holds the acknowledged position while 138 entries wait for replay);
//! - `skip-probe` (a plain topic step by step: sent with nobody attached, skip_all, acknowledged, skip/2).

use super::commands::{queue_snapshot_gated, queue_snapshot_of, queue_snapshot_read};
use super::envelope::{BrokerError, BrokerErrorCode};
use super::internal_stats::{LedgerSpan, Position};
use super::ports::{AgeScope, BrokerAdmin, PartitionedStatsMode, TopicRef};
use super::queue::*;
use super::topic_session::TopicSessionRegistry;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

fn fixture(name: &str) -> Value {
    let raw = match name {
        "stats" => include_str!("../../tests/fixtures/broker/queue/partitioned-stats-per-partition.json"),
        "internal" => include_str!("../../tests/fixtures/broker/queue/partitioned-internal-stats.json"),
        "demo-stats" => include_str!("../../tests/fixtures/broker/queue/demo-stats.json"),
        "demo-internal" => include_str!("../../tests/fixtures/broker/queue/demo-internal.json"),
        "readers-stats" => include_str!("../../tests/fixtures/broker/queue/readers-stats.json"),
        "readers-internal" => include_str!("../../tests/fixtures/broker/queue/readers-internal.json"),
        "gap3-stats" => include_str!("../../tests/fixtures/broker/queue/gap3-stats.json"),
        "gap3-internal" => include_str!("../../tests/fixtures/broker/queue/gap3-internal.json"),
        "key-shared-stats" => include_str!("../../tests/fixtures/broker/queue/key-shared-stats.json"),
        "key-shared-internal" => include_str!("../../tests/fixtures/broker/queue/key-shared-internal.json"),
        other => panic!("no fixture {other}"),
    };
    serde_json::from_str(raw).unwrap()
}

/// Answers the two queue reads from fixtures and counts them; every other read panics (the queue view issues no other).
struct QueueAdmin {
    /// `partitioned-stats` for a partitioned topic, `stats` for a plain one: each read takes the next, the last stays.
    stats: std::sync::Mutex<std::collections::VecDeque<Value>>,
    /// Stats as they stand once the cursors were read (`around_cursors`): what landed in between is in these only.
    after_cursors: Option<Value>,
    /// `partitioned-internalStats`, or `internalStats`.
    internal: Result<Value, BrokerError>,
    stats_reads: AtomicUsize,
    internal_reads: AtomicUsize,
}

fn admin_of(stats: Value, internal: Result<Value, BrokerError>) -> QueueAdmin {
    stats_in_turn(vec![stats], internal)
}

/// Stats answered in turn, one per read (the last again once they run out).
fn stats_in_turn(stats: Vec<Value>, internal: Result<Value, BrokerError>) -> QueueAdmin {
    QueueAdmin { stats: std::sync::Mutex::new(stats.into()), after_cursors: None, internal, stats_reads: AtomicUsize::new(0), internal_reads: AtomicUsize::new(0) }
}

/// Stats by when they are read: `before` until the cursors are read, `after` from then on.
fn around_cursors(before: Value, after: Value, internal: Value) -> QueueAdmin {
    QueueAdmin { after_cursors: Some(after), ..admin_of(before, Ok(internal)) }
}

impl QueueAdmin {
    fn next_stats(&self) -> Value {
        self.stats_reads.fetch_add(1, Ordering::SeqCst);
        if let Some(after) = self.after_cursors.as_ref().filter(|_| self.internal_reads.load(Ordering::SeqCst) > 0) {
            return after.clone();
        }
        let mut stats = self.stats.lock().unwrap();
        if stats.len() > 1 { stats.pop_front().unwrap() } else { stats[0].clone() }
    }
}

const P0: &str = "persistent://public/penguin-final-queue/orders-partition-0";
const P1: &str = "persistent://public/penguin-final-queue/orders-partition-1";

/// `orders`, partitioned.
fn admin() -> QueueAdmin {
    admin_of(fixture("stats"), Ok(fixture("internal")))
}

/// `orders`' partition 0 standing for a plain topic.
fn plain_admin() -> QueueAdmin {
    admin_of(fixture("stats")["partitions"][P0].clone(), Ok(fixture("internal")["partitions"][P0].clone()))
}

#[async_trait::async_trait]
impl BrokerAdmin for QueueAdmin {
    async fn broker_version(&self) -> Result<String, BrokerError> { panic!("not a queue read") }
    async fn list_clusters(&self) -> Result<Vec<String>, BrokerError> { panic!("not a queue read") }
    async fn list_tenants(&self) -> Result<Vec<String>, BrokerError> { panic!("not a queue read") }
    async fn list_namespaces(&self, _: &str) -> Result<Vec<String>, BrokerError> { panic!("not a queue read") }
    async fn list_topics(&self, _: &str, _: &str) -> Result<Vec<String>, BrokerError> { panic!("not a queue read") }
    async fn list_partitioned_topics(&self, _: &str, _: &str) -> Result<Vec<String>, BrokerError> { panic!("not a queue read") }
    async fn list_non_persistent_topics(&self, _: &str, _: &str) -> Result<Vec<String>, BrokerError> { panic!("not a queue read") }
    async fn get_topic_stats(&self, _: &TopicRef) -> Result<Value, BrokerError> { panic!("the queue view reads stats with no age") }
    async fn get_topic_stats_scoped(&self, _: &TopicRef, scope: AgeScope) -> Result<Value, BrokerError> {
        assert_eq!(scope, AgeScope::NotMeasured, "the queue view reads stats with no age");
        Ok(self.next_stats())
    }
    async fn get_topic_internal_stats(&self, _: &TopicRef) -> Result<Value, BrokerError> {
        self.internal_reads.fetch_add(1, Ordering::SeqCst);
        self.internal.clone()
    }
    async fn get_topic_partitioned_internal_stats(&self, _: &TopicRef) -> Result<Value, BrokerError> {
        self.internal_reads.fetch_add(1, Ordering::SeqCst);
        self.internal.clone()
    }
    async fn get_topic_partition_metadata(&self, _: &TopicRef) -> Result<Value, BrokerError> { panic!("not a queue read") }
    async fn get_topic_partitioned_stats(&self, _: &TopicRef, mode: PartitionedStatsMode) -> Result<Value, BrokerError> {
        assert_eq!(mode, PartitionedStatsMode::PerPartition);
        Ok(self.next_stats())
    }
    async fn get_latest_schema(&self, _: &TopicRef) -> Result<Value, BrokerError> { panic!("not a queue read") }
    async fn get_schema_version(&self, _: &TopicRef, _: u64) -> Result<Value, BrokerError> { panic!("not a queue read") }
    async fn get_namespace_retention(&self, _: &str, _: &str) -> Result<Value, BrokerError> { panic!("not a queue read") }
    async fn get_namespace_message_ttl(&self, _: &str, _: &str) -> Result<Value, BrokerError> { panic!("not a queue read") }
    async fn get_namespace_backlog_quota_map(&self, _: &str, _: &str) -> Result<Value, BrokerError> { panic!("not a queue read") }
}

fn topic(namespace: &str, name: &str, persistent: bool) -> TopicRef {
    TopicRef { tenant: "public".into(), namespace: namespace.into(), topic: name.into(), persistent }
}

fn orders(persistent: bool) -> TopicRef {
    topic("penguin-final-queue", "orders", persistent)
}

const fn pos(ledger_id: i64, entry_id: i64) -> Position {
    Position { ledger_id, entry_id }
}

fn m(id: &str, partition: Option<u32>) -> FollowedMessage {
    FollowedMessage { message_id: id.into(), partition }
}

const DEMO_P0: &str = "persistent://public/penguin-final-demo/refund-requested-partition-0";

fn demo() -> TopicRef {
    topic("penguin-final-demo", "refund-requested", true)
}

/// One subscription's cursor and numbers on the demo's partition 0.
#[derive(Clone, Copy)]
struct At {
    mark: &'static str,
    read: &'static str,
    acked_at: i64,
    expired: u64,
    dispatched: u64,
}

/// audit-sink there as captured: acknowledged to 538:2828, read to 538:3417 (the last entry is 538:4214), 3500
/// dispatched, one consumer, Shared, nothing parked.
const AUDIT: At = At { mark: "538:2828", read: "538:3417", acked_at: 1_795_751_198_257, expired: 0, dispatched: 3500 };

/// The demo's (stats, internalStats) with `sub` on partition 0 at `at`.
fn demo_at(sub: &str, at: At) -> (Value, Value) {
    let (mut stats, mut internal) = (fixture("demo-stats"), fixture("demo-internal"));
    let numbers = &mut stats["partitions"][DEMO_P0]["subscriptions"][sub];
    numbers["lastMarkDeleteAdvancedTimestamp"] = json!(at.acked_at);
    numbers["totalMsgExpired"] = json!(at.expired);
    numbers["msgOutCounter"] = json!(at.dispatched);
    let cursor = &mut internal["partitions"][DEMO_P0]["cursors"][sub];
    cursor["markDeletePosition"] = json!(at.mark);
    cursor["readPosition"] = json!(at.read);
    (stats, internal)
}

/// audit-sink later: moved to `mark` / `read`, acknowledged `acked_by` ms after the capture.
fn audit_later(mark: &'static str, read: &'static str, acked_by: i64, expired: u64, dispatched: u64) -> (Value, Value) {
    demo_at("audit-sink", At { mark, read, acked_at: AUDIT.acked_at + acked_by, expired, dispatched })
}

/// One read of the demo kept in `memory`, following `ids` on partition 0.
async fn seen(memory: &CursorMemory, (stats, internal): (Value, Value), ids: &[&str]) -> QueueSnapshotDto {
    let ids: Vec<FollowedMessage> = ids.iter().map(|id| m(id, Some(0))).collect();
    queue_snapshot_read(&admin_of(stats, Ok(internal)), Some((memory, "c@1")), &demo(), true, false, &ids).await.unwrap()
}

fn audit_states(snap: &QueueSnapshotDto) -> Vec<ProgressState> {
    snap.progress.iter().map(|p| said(p, "audit-sink").0).collect()
}

fn backlog(row: &QueuePartitionDto, sub: &str) -> Option<u64> {
    row.subscriptions.iter().find(|s| s.name == sub).and_then(|s| s.msg_backlog)
}

fn state_of<'a>(progress: &'a MessageProgressDto, sub: &str) -> &'a SubscriptionProgressDto {
    progress.subscriptions.iter().find(|s| s.subscription == sub).unwrap()
}

fn said(progress: &MessageProgressDto, sub: &str) -> (ProgressState, bool, Option<u64>) {
    let one = state_of(progress, sub);
    (one.state, one.proven, one.ahead_estimate)
}

/// One subscription as the queue reads it from a `stats` entry.
fn sub(entry: Value) -> QueueSubscriptionDto {
    let stats = crate::broker::stats::parse_topic_stats(&json!({ "subscriptions": { "s": entry.clone() } })).unwrap();
    let mut row = partition_of(0, "t".into(), &stats, &json!({ "subscriptions": { "s": entry } }));
    row.subscriptions.remove(0)
}

#[test]
fn partitioned_internal_stats_parse_every_partitions_cursors() {
    let (parsed, failed) = parse_partitioned_internal_stats(&fixture("internal")).unwrap();
    assert!(failed.is_empty());
    assert_eq!(parsed.len(), 3);
    let p0 = &parsed[P0];
    assert_eq!(p0.last_confirmed_entry, Some(pos(470, 8)));
    let refund = p0.cursors.iter().find(|c| c.subscription == "refund-worker").unwrap();
    assert_eq!((refund.mark_delete_position, refund.read_position), (pos(470, 6), pos(470, 9)));
    assert!(parse_partitioned_internal_stats(&json!({ "metadata": {} })).is_err(), "no partitions map is malformed, never empty");
}

#[tokio::test]
async fn a_partitioned_snapshot_has_every_partitions_backlog_rates_and_cursors() {
    let admin = admin();
    let snap = queue_snapshot_of(&admin, &orders(true), true, true, &[]).await.unwrap();
    assert_eq!(snap.partition_count, Some(3));
    assert!(!snap.metrics_are_lower_bounds);
    assert_eq!(snap.partitions.iter().map(|p| p.index).collect::<Vec<_>>(), [0, 1, 2]);
    // The broker's own numbers: refund-worker read 20 of 30, audit-sink none.
    assert_eq!(snap.partitions.iter().map(|p| backlog(p, "refund-worker")).collect::<Vec<_>>(), [Some(2), Some(0), Some(8)]);
    assert_eq!(snap.partitions.iter().map(|p| backlog(p, "audit-sink")).collect::<Vec<_>>(), [Some(9), Some(12), Some(9)]);
    assert_eq!(snap.partitions.iter().map(|p| p.msg_in_counter).collect::<Vec<_>>(), [Some(9), Some(12), Some(9)]);
    assert_eq!(snap.partitions[0].subscriptions[0].consumers, Some(0));
    assert!(snap.partitions.iter().all(|p| p.others.is_empty()));
    assert_eq!(snap.cursors, CursorRead::Read);
    assert_eq!(snap.cursor_error, None);
    assert_eq!(snap.partitions[1].cursors.as_ref().unwrap().len(), 2);
    // u64 counters cross IPC as text.
    let wire = serde_json::to_value(&snap).unwrap();
    assert_eq!(wire["partitions"][1]["msgInCounter"], "12");
    // What decides a read or a delivery, and where an id may be placed, stays here.
    for field in ["lastMarkDeleteAdvancedTimestamp", "totalMsgExpired", "msgOutCounter", "msgInReplay", "moved"] {
        assert!(wire["partitions"][0]["subscriptions"][1].get(field).is_none(), "{field}");
    }
    assert!(wire["partitions"][0].get("ledgers").is_none());
}

/// The demo topic under live traffic: every rate, count and type is the broker's own, partition by partition.
#[tokio::test]
async fn the_demo_topics_live_numbers_are_the_brokers_own() {
    let demo = topic("penguin-final-demo", "refund-requested", true);
    let raw = fixture("demo-stats");
    let snap = queue_snapshot_of(&admin_of(raw.clone(), Ok(fixture("demo-internal"))), &demo, true, false, &[]).await.unwrap();
    for row in &snap.partitions {
        let sent = &raw["partitions"][row.name.as_str()];
        let rate = |at: &Value| at.as_f64();
        // In and out differ in every partition (1.03331080 / 1.03331087 on P0): a swap or a misread fails here.
        assert_eq!(row.msg_rate_in, rate(&sent["msgRateIn"]), "{}", row.name);
        assert_ne!(row.msg_rate_in, row.msg_rate_out, "{}", row.name);
        let out = rate(&sent["subscriptions"]["refund-worker"]["msgRateOut"]).zip(rate(&sent["subscriptions"]["audit-sink"]["msgRateOut"]));
        assert_eq!(row.msg_rate_out, out.map(|(refund, audit)| audit + refund), "{}", row.name);
        // No Reader or compaction here: the subscriptions' rates add up to Pulsar's own partition rate.
        assert_eq!(row.msg_rate_out, rate(&sent["msgRateOut"]), "{}", row.name);
    }
    let p0 = &snap.partitions[0];
    let refund = p0.subscriptions.iter().find(|s| s.name == "refund-worker").unwrap();
    assert_eq!((refund.sub_type.as_deref(), refund.consumers, refund.msg_backlog), (Some("Shared"), Some(1), Some(44)));
    assert_eq!(refund.last_acked_at, Some(1_795_751_197_709));
    assert_eq!((refund.last_mark_delete_advanced_timestamp, refund.total_msg_expired), (Some(1_795_751_197_709), Some(0)));
    let audit = p0.subscriptions.iter().find(|s| s.name == "audit-sink").unwrap();
    assert_eq!((audit.sub_type.as_deref(), audit.consumers, audit.msg_backlog, audit.msg_rate_out), (Some("Shared"), Some(1), Some(1386), Some(0.0)));
    assert_eq!(snap.partitions.iter().map(|p| backlog(p, "audit-sink")).collect::<Vec<_>>(), [Some(1386), Some(1748), Some(1279)]);

    // A negative unacked count (Pulsar logs one and reports it) costs nothing.
    let mut stats = fixture("demo-stats");
    stats["partitions"]["persistent://public/penguin-final-demo/refund-requested-partition-1"]["subscriptions"]["audit-sink"]["consumers"][0]["unackedMessages"] = json!(-1);
    assert!(queue_snapshot_of(&admin_of(stats, Ok(fixture("demo-internal"))), &demo, true, false, &[]).await.is_ok());
}

#[tokio::test]
async fn cursors_are_read_only_when_asked_or_a_message_is_followed() {
    let admin = admin();
    let snap = queue_snapshot_of(&admin, &orders(true), true, false, &[]).await.unwrap();
    assert_eq!((snap.cursors, admin.internal_reads.load(Ordering::SeqCst)), (CursorRead::NotRequested, 0));
    assert!(snap.partitions.iter().all(|p| p.cursors.is_none()));
    let snap = queue_snapshot_of(&admin, &orders(true), true, false, &[m("470:8:0", None)]).await.unwrap();
    assert_eq!((snap.cursors, admin.internal_reads.load(Ordering::SeqCst)), (CursorRead::Read, 1));
}

/// With no read of Penguin's that saw the position behind the message, a cursor past it proves nothing.
#[tokio::test]
async fn a_cursor_past_the_message_with_no_earlier_look_is_passed() {
    let admin = admin();
    let ask = |message: FollowedMessage| {
        let admin = &admin;
        async move { queue_snapshot_of(admin, &orders(true), true, false, &[message]).await.unwrap().progress.remove(0) }
    };
    // The receipt id says -1 when the producer wrote to the partition itself; the send's own partition decides.
    let bare = ask(m("ledger=470;entry=5;partition=-1;batchIndex=-1", Some(0))).await;
    assert_eq!(bare.partition, Some(0));
    assert_eq!(said(&bare, "refund-worker"), (ProgressState::Passed, false, None), "past it, with nothing to show how");
    assert_eq!(said(&bare, "audit-sink"), (ProgressState::Waiting, false, Some(5)));
    // Another partition's message: P1's refund-worker is at it, audit-sink behind.
    let p1 = ask(m("469:11:1", None)).await;
    assert_eq!(said(&p1, "refund-worker").0, ProgressState::Passed);
    assert_eq!(said(&p1, "audit-sink").0, ProgressState::Waiting);
    // A fresh memory has seen nothing either.
    let memory = CursorMemory::default();
    assert_eq!(audit_states(&seen(&memory, audit_later("538:4100", "538:4150", 3000, 0, 4233), &["538:3000", "538:4000"]).await), [ProgressState::Passed; 2]);
}

/// Pulsar moves an acknowledged position with no acknowledgement (skip, clear-backlog, reset-cursor, TTL, a
/// subscription created after the message). A read is proven only by Penguin's own reads: one that saw the position
/// behind the message, then a window in which an acknowledgement moved it and the message was in a consumer's hands.
#[tokio::test]
async fn a_read_is_proven_only_by_what_penguins_own_reads_saw() {
    // The first read saw 538:3000 handed to audit-sink's consumer (read to 538:3417) and 538:4000 still waiting.
    let ids = ["538:3000", "538:4000"];
    let memory = CursorMemory::default();
    assert_eq!(audit_states(&seen(&memory, demo_at("audit-sink", AUDIT), &ids).await), [ProgressState::Delivered, ProgressState::Waiting]);
    // Acknowledged in order: the read position moved over 733 entries while 733 were dispatched.
    let read = seen(&memory, audit_later("538:4100", "538:4150", 3000, 0, 4233), &ids).await;
    assert_eq!(said(&read.progress[1], "audit-sink"), (ProgressState::Read, true, None));
    assert_eq!(audit_states(&read), [ProgressState::Read; 2]);
    // It stays read: the next read sees the same, a later one moves on.
    assert_eq!(audit_states(&seen(&memory, audit_later("538:4100", "538:4150", 3000, 0, 4233), &ids).await), [ProgressState::Read; 2]);
    assert_eq!(audit_states(&seen(&memory, audit_later("538:4200", "538:4210", 6000, 0, 4293), &ids).await), [ProgressState::Read; 2]);

    for (why, then) in [
        ("skip-all or clear-backlog, no acknowledgement", audit_later("538:4214", "538:4215", 0, 0, 3500)),
        ("an expiry", audit_later("538:4100", "538:4150", 3000, 2, 4233)),
        ("the topic reloaded: the dispatch count restarted", audit_later("538:4100", "538:4150", 3000, 0, 40)),
    ] {
        let memory = CursorMemory::default();
        seen(&memory, demo_at("audit-sink", AUDIT), &ids).await;
        assert_eq!(audit_states(&seen(&memory, then, &ids).await), [ProgressState::Passed; 2], "{why}");
    }

    // Read ahead with no consumer attached at the first read: nobody held 538:3000 (Pulsar hands it out again), so
    // that window cannot say who had it; 538:4000, dispatched since, can.
    let (mut stats, internal) = demo_at("audit-sink", AUDIT);
    stats["partitions"][DEMO_P0]["subscriptions"]["audit-sink"]["consumers"] = json!([]);
    let memory = CursorMemory::default();
    assert_eq!(audit_states(&seen(&memory, (stats, internal), &ids).await), [ProgressState::Waiting; 2]);
    assert_eq!(audit_states(&seen(&memory, audit_later("538:4100", "538:4150", 3000, 0, 4233), &ids).await), [ProgressState::Passed, ProgressState::Read]);

    // The finding's case: the backlog is cleared while the consumer acknowledges what came after. The read position
    // jumped 798 entries with 2 dispatched, so 538:4000 never reached a consumer.
    let memory = CursorMemory::default();
    seen(&memory, demo_at("audit-sink", AUDIT), &ids).await;
    let cleared = seen(&memory, audit_later("538:4214", "538:4215", 3000, 0, 3502), &ids).await;
    assert_eq!(said(&cleared.progress[1], "audit-sink"), (ProgressState::Passed, false, None));
    // What Pulsar does not record (stated in the notes): 538:3000 was already in the consumer's hands, and a clear
    // after that is not told apart from its acknowledgement.
    assert_eq!(said(&cleared.progress[0], "audit-sink").0, ProgressState::Read);
}

/// A consumer that acknowledges at once: the first read after the send already finds the position past the message.
/// The topic's first read looked at the cursors too, so Penguin saw it behind before the send.
#[tokio::test]
async fn a_message_acknowledged_before_the_first_follow_read_is_proven_by_the_look_before_the_send() {
    let memory = CursorMemory::default();
    let admin = admin_of(fixture("demo-stats"), Ok(fixture("demo-internal")));
    for _ in 0..2 {
        queue_snapshot_read(&admin, Some((&memory, "c@1")), &demo(), true, false, &[]).await.unwrap();
    }
    assert_eq!(admin.internal_reads.load(Ordering::SeqCst), 1, "the cursors once, on the topic's first read");
    // 538:4215 sent; refund-worker (read to the end, 538:4215) had it and acknowledged it before the next read.
    let (stats, mut internal) = demo_at("refund-worker", At { mark: "538:4215", read: "538:4216", acked_at: 1_795_751_199_000, expired: 0, dispatched: 4278 });
    internal["partitions"][DEMO_P0]["lastConfirmedEntry"] = json!("538:4215");
    let snap = seen(&memory, (stats, internal), &["538:4215"]).await;
    assert_eq!(said(&snap.progress[0], "refund-worker"), (ProgressState::Read, true, None));
    assert_eq!(said(&snap.progress[0], "audit-sink").0, ProgressState::Waiting);
    // Under another connection (or config version) Penguin has seen nothing: refund-worker is past 538:4100 there.
    let other = queue_snapshot_read(&admin_of(fixture("demo-stats"), Ok(fixture("demo-internal"))), Some((&memory, "c@2")), &demo(), true, false, &[m("538:4100", Some(0))]).await.unwrap();
    assert_eq!(said(&other.progress[0], "refund-worker").0, ProgressState::Passed);
}

/// A consumer that acknowledges while a follow read runs: its numbers before its cursors miss the acknowledgement and
/// its numbers after have it. It may have landed after its cursors (538:4215's) or before them (538:4214's, and
/// 538:4215, handed out, then skipped): the same numbers, so unsure, and passed.
#[tokio::test]
async fn an_acknowledgement_landing_while_a_follow_read_runs_proves_nothing() {
    let memory = CursorMemory::default();
    let ids = [m("538:4215", Some(0))];
    let t0 = 1_795_751_199_000_i64;
    let refund = |mark: &'static str, acked_at: i64| {
        let (stats, mut internal) = demo_at("refund-worker", At { mark, read: "538:4216", acked_at, expired: 0, dispatched: 4278 });
        internal["partitions"][DEMO_P0]["lastConfirmedEntry"] = json!("538:4215");
        (stats, internal)
    };
    // The first follow read: before its cursors nothing new; its cursors see 538:4215 handed out, not acknowledged;
    // the acknowledgement lands, and its numbers after already have it.
    let ((before, internal), (after, _)) = (refund("538:4214", t0), refund("538:4214", t0 + 40));
    let admin = stats_in_turn(vec![before, after], Ok(internal));
    let first = queue_snapshot_read(&admin, Some((&memory, "c@1")), &demo(), true, false, &ids).await.unwrap();
    assert_eq!(said(&first.progress[0], "refund-worker").0, ProgressState::Delivered);
    assert_eq!(admin.stats_reads.load(Ordering::SeqCst), 2, "a follow read reads the numbers before its cursors too");
    // The next: past it, and no acknowledgement since that read's numbers after its cursors: passed.
    let ((before, internal), (after, _)) = (refund("538:4215", t0 + 40), refund("538:4215", t0 + 40));
    let next = queue_snapshot_read(&stats_in_turn(vec![before, after], Ok(internal)), Some((&memory, "c@1")), &demo(), true, false, &ids).await.unwrap();
    assert_eq!(said(&next.progress[0], "refund-worker"), (ProgressState::Passed, false, None));
    // A read without the cursors takes the numbers once.
    let plain = admin_of(fixture("demo-stats"), Ok(fixture("demo-internal")));
    queue_snapshot_read(&plain, Some((&memory, "c@1")), &demo(), true, false, &[]).await.unwrap();
    assert_eq!((plain.stats_reads.load(Ordering::SeqCst), plain.internal_reads.load(Ordering::SeqCst)), (1, 0));
}

/// Send pressed: the page reads the cursors at once, with nothing followed yet, while the send runs. That read's
/// numbers after its cursors hold one dispatch and an acknowledgement its numbers before do not: 538:4215 handed out
/// and acknowledged after its cursors, or 538:4214 before them and 538:4215, never handed out, skipped. The same
/// numbers, so unsure, and passed.
#[tokio::test]
async fn a_message_read_while_the_press_read_runs_stays_passed() {
    let memory = CursorMemory::default();
    let t0 = 1_795_751_199_000_i64;
    let refund = |mark: &'static str, read: &'static str, acked_at: i64, dispatched: u64, last: &str| {
        let (stats, mut internal) = demo_at("refund-worker", At { mark, read, acked_at, expired: 0, dispatched });
        internal["partitions"][DEMO_P0]["lastConfirmedEntry"] = json!(last);
        (stats, internal)
    };
    // Before the press read's cursors everything to 538:4214 is acknowledged, and its cursors see the same (538:4215 is
    // not sent yet). 538:4215 then lands, is handed out and acknowledged: its numbers after already have that.
    let ((before, internal), (after, _)) =
        (refund("538:4214", "538:4215", t0, 4277, "538:4214"), refund("538:4215", "538:4216", t0 + 30, 4278, "538:4215"));
    let press = around_cursors(before, after, internal);
    queue_snapshot_read(&press, Some((&memory, "c@1")), &demo(), true, true, &[]).await.unwrap();
    assert_eq!(press.stats_reads.load(Ordering::SeqCst), 2, "a read that looks at the cursors takes the numbers before them too");
    // The first follow read: past it, nothing new since the press read's numbers after its cursors: passed.
    let follow = seen(&memory, refund("538:4215", "538:4216", t0 + 30, 4278, "538:4215"), &["538:4215"]).await;
    assert_eq!(said(&follow.progress[0], "refund-worker"), (ProgressState::Passed, false, None));
}

/// A look reads its numbers just before and just after its cursors, and what lands in between may sit on either side
/// of them. A skip of entries nobody was handed, next to an acknowledgement or dispatches landing while a look runs,
/// never reads as read, and a look without its numbers before its cursors proves nothing next to it.
#[tokio::test]
async fn a_skip_next_to_a_look_never_borrows_what_landed_while_the_look_ran() {
    use ProgressState::{Delivered, Passed, Read, Waiting};
    /// A follow read of 538:3421: audit-sink's numbers before its cursors are `before`'s; its cursors and its numbers
    /// after them are `after`'s.
    async fn look(memory: &CursorMemory, (before, _): (Value, Value), (after, internal): (Value, Value)) -> ProgressState {
        let admin = stats_in_turn(vec![before, after], Ok(internal));
        let snap = queue_snapshot_read(&admin, Some((memory, "c@1")), &demo(), true, false, &[m("538:3421", Some(0))]).await.unwrap();
        said(&snap.progress[0], "audit-sink").0
    }
    let audit = |mark, read, acked_by, dispatched| audit_later(mark, read, acked_by, 0, dispatched);
    // At the earlier look: 538:3417..3419 handed out and acknowledged just before its cursors (its numbers before miss
    // them, its numbers after have them); then 538:3420..3422, never handed out, are skipped.
    let memory = CursorMemory::default();
    assert_eq!(look(&memory, audit("538:3416", "538:3417", 0, 3500), audit("538:3419", "538:3420", 20, 3503)).await, Waiting);
    let start = look(&memory, audit("538:3422", "538:3423", 20, 3503), audit("538:3422", "538:3423", 20, 3503)).await;
    // At the later look: the same skip, then 538:3423..3425 handed out and acknowledged just after its cursors.
    let memory = CursorMemory::default();
    assert_eq!(look(&memory, audit("538:3419", "538:3420", 0, 3500), audit("538:3419", "538:3420", 0, 3500)).await, Waiting);
    let end = look(&memory, audit("538:3422", "538:3423", 0, 3500), audit("538:3422", "538:3423", 20, 3503)).await;
    assert_eq!([start, end], [Passed, Passed], "a skip read as read on numbers that landed while a look ran");
    // An acknowledgement between the looks (538:3417..3419's), but the dispatches next to the same skip landed while
    // a look ran: 538:3417..3419's just before the earlier look's cursors, or 538:3423..3425's after the later one's.
    let memory = CursorMemory::default();
    assert_eq!(look(&memory, audit("538:3416", "538:3417", 0, 3500), audit("538:3416", "538:3420", 0, 3503)).await, Waiting);
    let start = look(&memory, audit("538:3422", "538:3423", 20, 3503), audit("538:3422", "538:3423", 20, 3503)).await;
    let memory = CursorMemory::default();
    assert_eq!(look(&memory, audit("538:3416", "538:3420", 0, 3500), audit("538:3416", "538:3420", 0, 3500)).await, Waiting);
    let end = look(&memory, audit("538:3422", "538:3423", 20, 3500), audit("538:3422", "538:3423", 20, 3503)).await;
    assert_eq!([start, end], [Passed, Passed], "a skip read as read on dispatches that landed while a look ran");
    // A look without its numbers before its cursors (that read failed, or held nothing for audit-sink) cannot place
    // what landed while it ran: the later look (the same skip, then 538:3423..3425 handed out and acknowledged just
    // after its cursors), or the earlier one (538:3420..3422 handed out, then expired just after its cursors;
    // 538:3423..3425 read between the looks).
    let unread = || (json!({}), Value::Null);
    let memory = CursorMemory::default();
    assert_eq!(look(&memory, audit("538:3419", "538:3420", 0, 3500), audit("538:3419", "538:3420", 0, 3500)).await, Waiting);
    let later = look(&memory, unread(), audit("538:3422", "538:3423", 20, 3503)).await;
    let memory = CursorMemory::default();
    assert_eq!(look(&memory, unread(), audit_later("538:3419", "538:3423", 10, 3, 3503)).await, Delivered);
    let expired = audit_later("538:3425", "538:3426", 20, 3, 3506);
    let earlier = look(&memory, expired.clone(), expired).await;
    assert_eq!([later, earlier], [Passed, Passed], "a read proven next to a look without its numbers before its cursors");
    // A reload while a look runs restarts the dispatch count and rewinds the read position to the acknowledged one:
    // the later look (538:3423..3426 handed out, 538:3423 acknowledged, the reload after its numbers before rewinds the
    // rest away) or the earlier one (after its cursors; 538:3417..3419 handed out again). Next to the same skip: passed.
    let memory = CursorMemory::default();
    assert_eq!(look(&memory, audit("538:3419", "538:3420", 0, 3500), audit("538:3419", "538:3420", 0, 3500)).await, Waiting);
    let later = look(&memory, audit("538:3423", "538:3427", 20, 3504), audit("538:3423", "538:3424", 20, 0)).await;
    let memory = CursorMemory::default();
    assert_eq!(look(&memory, audit("538:3416", "538:3420", 0, 3500), audit("538:3416", "538:3420", 0, 0)).await, Waiting);
    let earlier = look(&memory, audit("538:3422", "538:3423", 20, 3), audit("538:3422", "538:3423", 20, 3)).await;
    assert_eq!([later, earlier], [Passed, Passed], "a skip read as read across a reload while a look ran");
    // Landing between the two looks, the same acknowledgement and dispatches prove it read.
    let memory = CursorMemory::default();
    assert_eq!(look(&memory, audit("538:3419", "538:3420", 0, 3500), audit("538:3419", "538:3420", 0, 3500)).await, Waiting);
    assert_eq!(look(&memory, audit("538:3422", "538:3423", 20, 3503), audit("538:3422", "538:3423", 20, 3503)).await, Read);
}

/// A subscription created after the message starts past it: nothing of Penguin's saw it behind.
#[tokio::test]
async fn a_subscription_created_after_the_message_is_passed() {
    let memory = CursorMemory::default();
    seen(&memory, demo_at("audit-sink", AUDIT), &[]).await;
    let (mut stats, mut internal) = demo_at("audit-sink", AUDIT);
    let mut late = stats["partitions"][DEMO_P0]["subscriptions"]["refund-worker"].clone();
    late["lastMarkDeleteAdvancedTimestamp"] = json!(1_795_751_199_000_i64);
    stats["partitions"][DEMO_P0]["subscriptions"]["late"] = late;
    let mut cursor = internal["partitions"][DEMO_P0]["cursors"]["refund-worker"].clone();
    cursor["markDeletePosition"] = json!("538:4214");
    cursor["readPosition"] = json!("538:4215");
    internal["partitions"][DEMO_P0]["cursors"]["late"] = cursor;
    let snap = seen(&memory, (stats, internal), &["538:4000"]).await;
    assert_eq!(said(&snap.progress[0], "late"), (ProgressState::Passed, false, None));
}

/// Reads that finish out of order (the page's and an AI call's) never rewind what Penguin saw; after a reset back,
/// what lies past the position waits again and the window that next passes it decides.
#[tokio::test]
async fn an_older_read_finishing_late_is_ignored_and_a_reset_back_unsettles() {
    // A look Penguin keeps also has its numbers before its cursors (without them it proves nothing): here the same.
    let rows = |(stats, internal): (Value, Value)| async move {
        let mut rows = queue_snapshot_of(&admin_of(stats.clone(), Ok(internal)), &demo(), true, true, &[]).await.unwrap().partitions;
        note_before(&mut rows, &stats, true);
        rows
    };
    let at = |id: &str, rows: &[QueuePartitionDto]| said(&locate(&m(id, Some(0)), true, rows), "audit-sink").0;
    let (memory, t0) = (CursorMemory::default(), Instant::now());
    let ms = |n: u64| t0 + Duration::from_millis(n);
    memory.record("s", t0, &mut rows(demo_at("audit-sink", AUDIT)).await);
    // A skip passes 538:3000 with no acknowledgement.
    memory.record("s", ms(20), &mut rows(audit_later("538:4214", "538:4215", 0, 0, 3500)).await);
    // The read from before the skip finishes late: taken as the newest, the next window would start before the skip.
    memory.record("s", ms(10), &mut rows(demo_at("audit-sink", AUDIT)).await);
    // Then what came next is dispatched and acknowledged.
    let (stats, mut internal) = audit_later("538:4220", "538:4221", 3000, 0, 3506);
    internal["partitions"][DEMO_P0]["lastConfirmedEntry"] = json!("538:4220");
    let mut acked = rows((stats, internal)).await;
    memory.record("s", ms(30), &mut acked);
    assert_eq!((at("538:3000", &acked), at("538:4218", &acked)), (ProgressState::Passed, ProgressState::Read));
    // Reset back before 538:3000: waiting again; then skipped past with no acknowledgement: passed, 538:4218 too.
    let (stats, mut internal) = audit_later("538:2900", "538:2901", 3000, 0, 3506);
    internal["partitions"][DEMO_P0]["lastConfirmedEntry"] = json!("538:4220");
    let mut back = rows((stats, internal)).await;
    memory.record("s", ms(40), &mut back);
    assert_eq!(at("538:3000", &back), ProgressState::Waiting);
    let (stats, mut internal) = audit_later("538:4220", "538:4221", 3000, 0, 3506);
    internal["partitions"][DEMO_P0]["lastConfirmedEntry"] = json!("538:4220");
    let mut skipped = rows((stats, internal)).await;
    memory.record("s", ms(50), &mut skipped);
    assert_eq!((at("538:3000", &skipped), at("538:4218", &skipped)), (ProgressState::Passed, ProgressState::Passed));
}

/// The finding's case on real Pulsar (`skip-probe.json`, captured from 4.2.4): skip_all and skip/2 moved the read
/// position 20 and 2 entries with nothing dispatched and the acknowledgement time unchanged; a consumer's
/// acknowledgements moved the time, and the read position by exactly what was dispatched.
#[tokio::test]
async fn on_real_pulsar_a_skip_never_reads_as_read_and_acknowledgements_do() {
    use ProgressState::{Passed, Read, Unknown, Waiting};
    let probe: Value = serde_json::from_str(include_str!("../../tests/fixtures/broker/queue/skip-probe.json")).unwrap();
    // 749:5 sent while nobody was attached, then cleared; 749:21 and 749:25 acknowledged; 749:28 skipped.
    async fn step(probe: &Value, name: &str, memory: &CursorMemory) -> Vec<ProgressState> {
        let (stats, internal) = (probe["steps"][name]["stats"].clone(), probe["steps"][name]["internal"].clone());
        let ids: Vec<FollowedMessage> = ["749:5", "749:21", "749:25", "749:28"].iter().map(|id| m(id, None)).collect();
        let q = topic("penguin-final-review-rust2", "q", true);
        let snap = queue_snapshot_read(&admin_of(stats, Ok(internal)), Some((memory, "probe")), &q, false, false, &ids).await.unwrap();
        snap.progress.iter().map(|p| said(p, "s").0).collect()
    }
    // Penguin reads every step (an id not sent yet is not placed).
    let memory = CursorMemory::default();
    assert_eq!(step(&probe, "1-produced", &memory).await, [Waiting, Unknown, Unknown, Unknown]);
    assert_eq!(step(&probe, "2-cleared", &memory).await, [Passed, Unknown, Unknown, Unknown]);
    assert_eq!(step(&probe, "3-acked", &memory).await, [Passed, Read, Unknown, Unknown]);
    assert_eq!(step(&probe, "4-acked", &memory).await, [Passed, Read, Read, Unknown]);
    assert_eq!(step(&probe, "5-waiting", &memory).await, [Passed, Read, Read, Waiting]);
    assert_eq!(step(&probe, "6-skipped", &memory).await, [Passed, Read, Read, Passed]);
    // No read between the clear and the acknowledgements after it: the read position went 23 entries with 3
    // dispatched, so nothing in that window is proven (749:21 too: the window cannot tell it from the cleared ones).
    let memory = CursorMemory::default();
    step(&probe, "1-produced", &memory).await;
    assert_eq!(step(&probe, "3-acked", &memory).await, [Passed, Passed, Unknown, Unknown]);
}

/// The read position's travel is counted across a ledger rollover; a ledger missing from the list counts nothing.
#[tokio::test]
async fn the_read_positions_travel_is_counted_across_a_ledger_rollover() {
    let rolled = |dispatched: u64, ledgers: Value| {
        let (stats, mut internal) = audit_later("716:5", "716:8", 3000, 0, dispatched);
        internal["partitions"][DEMO_P0]["lastConfirmedEntry"] = json!("716:9");
        internal["partitions"][DEMO_P0]["ledgers"] = ledgers;
        (stats, internal)
    };
    let both = json!([{ "ledgerId": 538, "entries": 4215 }, { "ledgerId": 716, "entries": 0 }]);
    // From 538:3417 to 716:8: the 798 entries left in ledger 538, then 8.
    for (dispatched, ledgers, want) in [
        (3500 + 806, both.clone(), [ProgressState::Read, ProgressState::Read]),
        (3500 + 805, both, [ProgressState::Passed, ProgressState::Passed]),
        // 538 trimmed from the list: its id is not placed, and the travel cannot be counted.
        (3500 + 806, json!([{ "ledgerId": 716, "entries": 0 }]), [ProgressState::Unknown, ProgressState::Passed]),
    ] {
        let memory = CursorMemory::default();
        seen(&memory, demo_at("audit-sink", AUDIT), &[]).await;
        assert_eq!(audit_states(&seen(&memory, rolled(dispatched, ledgers), &["538:4000", "716:2"]).await), want, "{dispatched}");
    }
}

/// A read position past the message proves a consumer has it only when one is attached (with none, Pulsar rewinds
/// to redeliver), the dispatcher is not Key_Shared (it reads ahead and parks a busy key's entries) and nothing waits
/// for redelivery.
#[tokio::test]
async fn a_read_position_past_the_message_proves_delivery_only_to_an_attached_consumer() {
    // orders: refund-worker read to 470:9 on P0, acknowledged to 470:6, nobody attached.
    let nobody = queue_snapshot_of(&admin(), &orders(true), true, false, &[m("ledger=470;entry=8;partition=0;batchIndex=-1", None)]).await.unwrap();
    assert_eq!(said(&nobody.progress[0], "refund-worker"), (ProgressState::Waiting, false, Some(1)));
    assert_eq!(said(&nobody.progress[0], "audit-sink"), (ProgressState::Waiting, false, Some(8)));

    // demo: Shared, one consumer each, nothing in replay.
    let demo = topic("penguin-final-demo", "refund-requested", true);
    let ids = [m("538:4200", Some(0)), m("538:3416", Some(0)), m("538:3417", Some(0))];
    let snap = queue_snapshot_of(&admin_of(fixture("demo-stats"), Ok(fixture("demo-internal"))), &demo, true, false, &ids).await.unwrap();
    assert_eq!(said(&snap.progress[0], "refund-worker"), (ProgressState::Delivered, true, None));
    assert_eq!(said(&snap.progress[1], "audit-sink"), (ProgressState::Delivered, true, None));
    // Exactly at the read position is the next entry to dispatch, not one handed out.
    assert_eq!(said(&snap.progress[2], "audit-sink"), (ProgressState::Waiting, false, Some(588)));
    // Something parked for redelivery: the read position no longer says who holds what.
    let mut stats = fixture("demo-stats");
    stats["partitions"]["persistent://public/penguin-final-demo/refund-requested-partition-0"]["subscriptions"]["refund-worker"]["msgInReplay"] = json!(3);
    let parked = queue_snapshot_of(&admin_of(stats, Ok(fixture("demo-internal"))), &demo, true, false, &ids[..1]).await.unwrap();
    assert_eq!(said(&parked.progress[0], "refund-worker").0, ProgressState::Waiting);

    // key-shared (plain topic): read to 677:400, acknowledged to 677:-1, 2 consumers, 138 in replay, backlog 140.
    let ks = admin_of(fixture("key-shared-stats"), Ok(fixture("key-shared-internal")));
    let snap = queue_snapshot_of(&ks, &topic("penguin-final-review-f25ks", "ks", true), false, false, &[m("677:350", None)]).await.unwrap();
    // Waiting, and the estimate never says more are ahead than the subscription's whole backlog.
    assert_eq!(said(&snap.progress[0], "ks"), (ProgressState::Waiting, false, Some(140)));

    // Each rule on its own, the rest as for a Shared subscription that delivers: Key_Shared with nothing parked, or a
    // broker that does not say what waits for redelivery, withholds it.
    let cursor = QueueCursorDto { subscription: "s".into(), mark_delete_position: pos(470, 6), read_position: pos(470, 9) };
    let at_8 = |entry: Value| progress_of(&cursor, pos(470, 8), &sub(entry), None, None).state;
    assert_eq!(at_8(json!({ "type": "Shared", "msgInReplay": 0, "consumers": [{ "consumerName": "c" }] })), ProgressState::Delivered);
    assert_eq!(at_8(json!({ "type": "Key_Shared", "msgInReplay": 0, "consumers": [{ "consumerName": "c" }] })), ProgressState::Waiting);
    assert_eq!(at_8(json!({ "type": "Shared", "consumers": [{ "consumerName": "c" }] })), ProgressState::Waiting, "msgInReplay unreported");
    assert_eq!(at_8(json!({ "type": "Shared", "msgInReplay": "0", "consumers": [{ "consumerName": "c" }] })), ProgressState::Waiting, "msgInReplay of the wrong type");
}

#[tokio::test]
async fn without_cursors_nothing_is_claimed() {
    let admin = admin_of(fixture("stats"), Err(BrokerError { code: BrokerErrorCode::Forbidden, message: "403".into(), retryable: false }));
    let snap = queue_snapshot_of(&admin, &orders(true), true, false, &[m("470:5:0", None), m("not-an-id", Some(0)), m("470:5", Some(7))]).await.unwrap();
    assert_eq!((snap.cursors, snap.cursor_error.as_deref()), (CursorRead::Failed, Some("403")));
    for progress in &snap.progress {
        assert_eq!(progress.subscriptions.len(), 2, "every subscription is named, as unknown");
        assert!(progress.subscriptions.iter().all(|s| s.state == ProgressState::Unknown && !s.proven && s.ahead_estimate.is_none()));
    }
    assert_eq!(snap.progress[1].position, None);
    // Stats still came back: a failed cursor read never hides the backlog.
    assert_eq!(backlog(&snap.partitions[2], "refund-worker"), Some(8));
}

/// Ledger ids are cluster-wide and only grow: an id from another partition or topic sits behind every newer cursor,
/// so it is placed only inside its partition's own ledgers, at or before the last entry.
#[tokio::test]
async fn an_id_outside_its_partitions_ledgers_is_never_placed() {
    let ids = [m("469:5", Some(2)), m("100:5", Some(0)), m("470:99", Some(0)), m("470:5", Some(0))];
    let snap = queue_snapshot_of(&admin(), &orders(true), true, false, &ids).await.unwrap();
    for wrong in &snap.progress[..3] {
        assert!(wrong.subscriptions.iter().all(|s| s.state == ProgressState::Unknown && !s.proven), "{wrong:?}");
        assert_eq!(wrong.subscriptions.len(), 2);
    }
    assert_eq!(said(&snap.progress[3], "refund-worker").0, ProgressState::Passed, "its own entry is placed");
    // A closed ledger holds as many entries as it reports.
    let mut internal = fixture("internal");
    internal["partitions"][P0]["ledgers"] = json!([{ "ledgerId": 460, "entries": 3 }, { "ledgerId": 470, "entries": 0 }]);
    let snap = queue_snapshot_of(&admin_of(fixture("stats"), Ok(internal)), &orders(true), true, false, &[m("460:2", Some(0)), m("460:3", Some(0))]).await.unwrap();
    assert_eq!(said(&snap.progress[0], "refund-worker").0, ProgressState::Passed);
    assert_eq!(said(&snap.progress[1], "refund-worker").0, ProgressState::Unknown);
}

/// An unknown says why, never a guess: a ledger older than every one the partition lists (trimmed), a position the
/// partition does not have, an id that is not one, a partition it does not have, cursors unread. A send to a
/// partitioned topic's parent keeps no partition: the partition whose ledgers hold the id is its own (ledger ids are
/// cluster-wide). A cursor past the message with no earlier look of Penguin's says it has no baseline.
#[tokio::test]
async fn an_unplaced_message_says_why_and_an_id_without_a_partition_finds_its_own() {
    let ids = [
        m("100:5", Some(0)),
        m("471:5", Some(0)),
        m("470:99", Some(0)),
        m("not-an-id", Some(0)),
        m("470:5", Some(7)),
        m("470:99", None),
        m("ledger=470;entry=5;partition=-1;batchIndex=-1", None),
        m("100:5", None),
    ];
    let snap = queue_snapshot_of(&admin(), &orders(true), true, false, &ids).await.unwrap();
    let reasons: Vec<Option<ProgressReason>> = snap.progress.iter().map(|p| p.reason).collect();
    use ProgressReason::*;
    // No partition and partitions that disagree on why (past p0's last entry, newer than p1's, older than p2's): unknown.
    // Older than every partition's ledgers: they all say trimmed, so that is the why.
    assert_eq!(reasons, [Some(LedgerTrimmed), Some(NotInPartition), Some(NotInPartition), Some(BadMessageId), Some(PartitionUnknown), Some(PartitionUnknown), None, Some(LedgerTrimmed)]);
    assert_eq!(snap.progress[7].partition, None, "trimmed everywhere is not placed in a partition");
    for unplaced in &snap.progress[..6] {
        assert!(unplaced.subscriptions.iter().all(|s| s.state == ProgressState::Unknown && !s.proven), "{unplaced:?}");
    }
    let bare = &snap.progress[6];
    assert_eq!(bare.partition, Some(0), "found in partition 0's ledgers");
    assert_eq!((said(bare, "refund-worker"), state_of(bare, "refund-worker").reason), ((ProgressState::Passed, false, None), Some(NoBaseline)));
    assert_eq!((said(bare, "audit-sink").0, state_of(bare, "audit-sink").reason), (ProgressState::Waiting, None));

    let failed = admin_of(fixture("stats"), Err(BrokerError { code: BrokerErrorCode::Forbidden, message: "403".into(), retryable: false }));
    let snap = queue_snapshot_of(&failed, &orders(true), true, false, &[m("470:5", Some(0))]).await.unwrap();
    assert_eq!(snap.progress[0].reason, Some(CursorsUnread));
    // No partition and no ledger list read anywhere: the cursors were not read, not "no partition holds it".
    let snap = queue_snapshot_of(&failed, &orders(true), true, false, &[m("470:5", None)]).await.unwrap();
    assert_eq!(snap.progress[0].reason, Some(CursorsUnread));

    // QAT's shape: one partition, the ledger trimmed, a send receipt that kept no partition.
    let (mut stats, mut internal) = (fixture("stats"), fixture("internal"));
    for v in [&mut stats, &mut internal] {
        v["metadata"]["partitions"] = json!(1);
        v["partitions"].as_object_mut().unwrap().retain(|k, _| k == P0);
    }
    let snap = queue_snapshot_of(&admin_of(stats, Ok(internal)), &orders(true), true, false, &[m("100:5", None)]).await.unwrap();
    assert_eq!(snap.progress[0].reason, Some(LedgerTrimmed));
}

/// Readers (Penguin's own live view and search included) never acknowledge, and `__compaction` is Pulsar's: neither
/// is anybody's subscription, so neither is counted, drawn or judged.
#[tokio::test]
async fn readers_and_compaction_are_listed_apart_and_never_judged() {
    let refunds = topic("penguin-final-review-f3-8a731b", "refunds", true);
    let p0 = "persistent://public/penguin-final-review-f3-8a731b/refunds-partition-0";
    let mut stats = fixture("readers-stats");
    // The reader reads as fast as the subscription: Pulsar's partition rate counts both.
    for (name, rate) in [("owner-sub", 0.4), ("penguin-live-f3probe", 0.4)] {
        stats["partitions"][p0]["subscriptions"][name]["msgRateOut"] = json!(rate);
    }
    stats["partitions"][p0]["msgRateOut"] = json!(0.8);
    let admin = admin_of(stats.clone(), Ok(fixture("readers-internal")));
    let snap = queue_snapshot_of(&admin, &refunds, true, false, &[m("662:6", Some(0))]).await.unwrap();
    let row = &snap.partitions[0];
    assert_eq!(row.subscriptions.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["owner-sub"]);
    assert_eq!(
        row.others,
        [
            QueueOtherDto { name: "__compaction".into(), kind: OtherCursor::Compaction },
            QueueOtherDto { name: "penguin-live-f3probe".into(), kind: OtherCursor::Reader }
        ]
    );
    assert_eq!(row.msg_rate_out, Some(0.4), "read out by the topic's own subscriptions only");
    assert_eq!(snap.progress[0].subscriptions.iter().map(|s| s.subscription.as_str()).collect::<Vec<_>>(), ["owner-sub"]);
    // An older broker that does not say isDurable: Penguin's own reader is still known by name, nothing else is.
    for name in ["owner-sub", "penguin-live-f3probe"] {
        stats["partitions"][p0]["subscriptions"][name].as_object_mut().unwrap().remove("isDurable");
    }
    let snap = queue_snapshot_of(&admin_of(stats, Ok(fixture("readers-internal"))), &refunds, true, false, &[]).await.unwrap();
    assert_eq!(snap.partitions[0].subscriptions.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["owner-sub"]);
    assert_eq!(snap.partitions[0].others.len(), 2);
}

/// Real Pulsar leaves a partition it could not read out of both answers (and sends no `failedPartitions`): the view
/// shows what came back, as lower bounds.
#[tokio::test]
async fn a_partition_pulsar_left_out_makes_the_totals_lower_bounds() {
    let gap = admin_of(fixture("gap3-stats"), Ok(fixture("gap3-internal")));
    let snap = queue_snapshot_of(&gap, &topic("penguin-final-review-numbers", "gap3", true), true, true, &[]).await.unwrap();
    assert_eq!(snap.partitions.iter().map(|p| p.index).collect::<Vec<_>>(), [0, 2]);
    assert_eq!((snap.partition_count, snap.metrics_are_lower_bounds), (Some(3), true));
    assert_eq!((snap.cursors, snap.cursor_error), (CursorRead::Read, None));
}

/// One partition's unreadable cursors cost that partition only, and the snapshot says which.
#[tokio::test]
async fn one_partitions_unreadable_cursors_cost_only_that_partition() {
    let mut internal = fixture("internal");
    internal["partitions"][P1]["cursors"]["refund-worker"]["markDeletePosition"] = json!("not-a-position");
    let snap = queue_snapshot_of(&admin_of(fixture("stats"), Ok(internal.clone())), &orders(true), true, false, &[m("469:11", Some(1)), m("470:5", Some(0))]).await.unwrap();
    assert_eq!(snap.cursors, CursorRead::Read);
    let error = snap.cursor_error.as_deref().unwrap();
    assert!(error.contains("orders-partition-1") && error.contains("markDeletePosition") && !error.contains("partition-0"), "{error}");
    assert!(snap.partitions[1].cursors.is_none() && snap.partitions[0].cursors.is_some());
    assert!(snap.progress[0].subscriptions.iter().all(|s| s.state == ProgressState::Unknown));
    assert_eq!(said(&snap.progress[1], "refund-worker").0, ProgressState::Passed);
    // None readable: the cursors failed.
    for name in [P0, "persistent://public/penguin-final-queue/orders-partition-2"] {
        internal["partitions"][name]["cursors"]["audit-sink"]["readPosition"] = json!("x");
    }
    let snap = queue_snapshot_of(&admin_of(fixture("stats"), Ok(internal)), &orders(true), true, true, &[]).await.unwrap();
    assert_eq!(snap.cursors, CursorRead::Failed);
}

#[tokio::test]
async fn a_plain_topic_is_one_lane_and_its_messages_need_no_partition() {
    let admin = plain_admin();
    let snap = queue_snapshot_of(&admin, &orders(true), false, false, &[m("ledger=470;entry=8;partition=-1;batchIndex=-1", None)]).await.unwrap();
    assert_eq!((snap.partitions.len(), snap.partition_count, snap.partitioned), (1, None, false));
    assert_eq!(snap.partitions[0].name, "persistent://public/penguin-final-queue/orders");
    assert_eq!(snap.progress[0].partition, None);
    // Read to 470:9 but nobody attached: Pulsar will hand it out again, so it waits.
    assert_eq!(said(&snap.progress[0], "refund-worker"), (ProgressState::Waiting, false, Some(1)));
    assert_eq!((admin.stats_reads.load(Ordering::SeqCst), admin.internal_reads.load(Ordering::SeqCst)), (1, 1));
}

#[tokio::test]
async fn refusals_are_said_before_anything_is_read() {
    let admin = admin();
    let error = queue_snapshot_of(&admin, &orders(false), false, false, &[]).await.unwrap_err();
    assert!(error.message.contains("non-persistent"), "{}", error.message);
    let many: Vec<FollowedMessage> = (0..21).map(|i| m(&format!("1:{i}"), None)).collect();
    assert!(queue_snapshot_of(&admin, &orders(true), true, false, &many).await.is_err());
    assert_eq!((admin.stats_reads.load(Ordering::SeqCst), admin.internal_reads.load(Ordering::SeqCst)), (0, 0));
}

/// Invariant 9: the queue reads only a topic opened in this session, at the connection's current config, in the
/// layout its open recorded. A refusal reads nothing.
#[tokio::test]
async fn the_session_gate_reads_only_a_topic_opened_in_this_session() {
    let admin = admin();
    let registry = TopicSessionRegistry::new();
    let memory = CursorMemory::default();
    let session = registry.begin("c1", 3);
    let orders = orders(true);
    let not_opened = queue_snapshot_gated(&admin, &registry, &memory, &session, "c1", 3, &orders, Some(true), true, &[]).await.unwrap_err();
    assert_eq!(not_opened.code, BrokerErrorCode::ReadOnlyBlocked);
    assert!(not_opened.message.contains("Not opened in this session"), "{}", not_opened.message);
    registry.mark_opened(&session, "c1", 3, "persistent://public/penguin-final-queue/orders", true).unwrap();
    // The page's layout must be the one the open recorded.
    let mismatch = queue_snapshot_gated(&admin, &registry, &memory, &session, "c1", 3, &orders, Some(false), true, &[]).await.unwrap_err();
    assert!(mismatch.message.contains("Partition layout changed"), "{}", mismatch.message);
    // A newer configuration of the connection, or another connection, opened nothing.
    for (connection, version) in [("c1", 4), ("c2", 3)] {
        let error = queue_snapshot_gated(&admin, &registry, &memory, &session, connection, version, &orders, None, true, &[]).await.unwrap_err();
        assert!(error.message.contains("Not opened in this session"), "{connection} v{version}: {}", error.message);
    }
    assert_eq!((admin.stats_reads.load(Ordering::SeqCst), admin.internal_reads.load(Ordering::SeqCst)), (0, 0), "a refusal reads nothing");
    // Opened: read in the recorded layout (the AI's tools claim none; the page claims the same). The first read
    // looks at the cursors too, the next does not.
    for claimed in [None, Some(true)] {
        let snap = queue_snapshot_gated(&admin, &registry, &memory, &session, "c1", 3, &orders, claimed, false, &[]).await.unwrap();
        assert_eq!((snap.partitioned, snap.partitions.len()), (true, 3));
    }
    assert_eq!(admin.internal_reads.load(Ordering::SeqCst), 1);
    registry.end(&session);
    assert!(queue_snapshot_gated(&admin, &registry, &memory, &session, "c1", 3, &orders, None, false, &[]).await.is_err(), "an ended session opens nothing");
    // The first read took the numbers before its cursors and after them; the second, without the cursors, once.
    assert_eq!(admin.stats_reads.load(Ordering::SeqCst), 3);
}

#[test]
fn message_ids_parse_from_receipts_and_short_forms() {
    assert_eq!(parse_message_id("ledger=12;entry=3;partition=2;batchIndex=-1;batchSize=-1;ackSet=;firstChunk="), Some((pos(12, 3), Some(2))));
    assert_eq!(parse_message_id("ledger=12;entry=3;partition=-1"), Some((pos(12, 3), None)));
    assert_eq!(parse_message_id("12:3"), Some((pos(12, 3), None)));
    assert_eq!(parse_message_id("12:3:1"), Some((pos(12, 3), Some(1))));
    for bad in ["", "12", "a:b", "-1:3", "ledger=12"] {
        assert_eq!(parse_message_id(bad), None, "{bad}");
    }
    assert_eq!(partition_index("persistent://t/n/x-partition-11"), Some(11));
    assert_eq!(partition_index("persistent://t/n/x"), None);
}

#[test]
fn the_ahead_estimate_is_counted_in_the_partitions_ledgers() {
    let cursor = |mark: Position, read: Position| QueueCursorDto { subscription: "s".into(), mark_delete_position: mark, read_position: read };
    let attached = sub(json!({ "type": "Shared", "msgInReplay": 0, "consumers": [{ "consumerName": "c" }] }));
    assert_eq!(progress_of(&cursor(pos(5, 9), pos(5, 10)), pos(6, 2), &attached, None, None).ahead_estimate, None, "another ledger, none listed: no count");
    // The demo topic after a rollover: acknowledged to 538:7152 of 7200 entries, the message 716:0 the first of the
    // open ledger. 47 entries are left in 538 after the acknowledged one; across an empty 600 and 2 of 716 more.
    let span = |ledger_id: i64, entries: u64| LedgerSpan { ledger_id, entries: Some(entries) };
    let listed = [span(538, 7200), span(600, 0), span(716, 0)];
    let waiting = sub(json!({ "type": "Shared", "msgBacklog": 48, "consumers": [] }));
    let rolled = |at: Position| progress_of(&cursor(pos(538, 7152), pos(538, 7153)), at, &waiting, Some(&listed), Some(pos(716, 2))).ahead_estimate;
    assert_eq!(rolled(pos(716, 0)), Some(47));
    assert_eq!(rolled(pos(716, 2)), Some(48), "never more than the backlog");
    // A ledger between them not listed (trimmed, or never read): no count.
    let gap = [span(538, 7200), span(716, 0)];
    let skipped = progress_of(&cursor(pos(537, 4), pos(537, 5)), pos(716, 0), &waiting, Some(&gap), Some(pos(716, 2)));
    assert_eq!((skipped.state, skipped.ahead_estimate), (ProgressState::Waiting, None));
    // From the start of the open ledger (`-1`): every entry before it.
    assert_eq!(progress_of(&cursor(pos(716, -1), pos(716, 0)), pos(716, 2), &waiting, Some(&listed), Some(pos(716, 2))).ahead_estimate, Some(2));
    assert_eq!(progress_of(&cursor(pos(5, 2), pos(5, 3)), pos(5, 9), &attached, None, None).ahead_estimate, Some(6));
    assert_eq!(progress_of(&cursor(pos(6, 2), pos(6, 3)), pos(5, 9), &attached, None, None).state, ProgressState::Passed, "a later ledger is past it");
    // At the read position is the next entry to hand out: the normal live state of a message just sent.
    let at_read = progress_of(&cursor(pos(470, 6), pos(470, 9)), pos(470, 9), &attached, None, None);
    assert_eq!((at_read.state, at_read.proven, at_read.ahead_estimate), (ProgressState::Waiting, false, Some(2)));
    let first = progress_of(&cursor(pos(470, -1), pos(470, 0)), pos(470, 0), &attached, None, None);
    assert_eq!((first.state, first.proven, first.ahead_estimate), (ProgressState::Waiting, false, Some(0)));
    assert_eq!(progress_of(&cursor(pos(470, 6), pos(470, 9)), pos(470, 8), &attached, None, None).state, ProgressState::Delivered);
    // Entries acknowledged one by one leave the acknowledged position behind: never more ahead than the backlog.
    let few_left = sub(json!({ "type": "Shared", "msgBacklog": 2, "consumers": [] }));
    assert_eq!(progress_of(&cursor(pos(540, 100), pos(540, 4037)), pos(540, 4037), &few_left, None, None).ahead_estimate, Some(2));
}

#[test]
fn a_subscriptions_newest_acknowledgement_is_its_consumers_newest_and_unknown_stays_unknown() {
    let acked = |sub: Value| {
        let stats = crate::broker::stats::parse_topic_stats(&serde_json::json!({ "subscriptions": { "s": sub } })).unwrap();
        subscriptions_of(&stats)[0].last_acked_at
    };
    let consumers = |list: Value| acked(serde_json::json!({ "msgBacklog": 3, "consumers": list }));
    assert_eq!(consumers(serde_json::json!([{ "lastAckedTimestamp": 1_795_752_619_000_i64 }, { "lastAckedTimestamp": 0 }, { "lastAckedTimestamp": 1_795_752_600_000_i64 }])), Some(1_795_752_619_000));
    assert_eq!(consumers(serde_json::json!([{ "lastAckedTimestamp": 0 }])), Some(0), "never acknowledged is a fact");
    assert_eq!(consumers(serde_json::json!([])), Some(0));
    assert_eq!(consumers(serde_json::json!([{ "lastAckedTimestamp": 5 }, { "consumerName": "c" }])), None, "a consumer that did not say");
    assert_eq!(acked(serde_json::json!({ "msgBacklog": 3 })), None, "no consumer list");
}

/// `msgBacklog` counts entries (a producer's batch is one) and `msgInCounter` messages: a partition read with its
/// cursors carries its own entry count, so the page can draw arrivals in the backlog's unit.
#[tokio::test]
async fn a_partitions_entry_count_rides_with_its_cursors() {
    let admin = admin();
    let snap = queue_snapshot_of(&admin, &orders(true), true, true, &[]).await.unwrap();
    assert_eq!(snap.partitions.iter().map(|p| p.entries_added_counter).collect::<Vec<_>>(), vec![Some(9), Some(12), Some(9)]);
    let wire = serde_json::to_value(&snap.partitions[1]).unwrap();
    assert_eq!(wire["entriesAddedCounter"], json!("12"), "a counter rides as decimal text, like msgInCounter");
    let plain = queue_snapshot_of(&admin, &orders(true), true, false, &[]).await.unwrap();
    assert!(plain.partitions.iter().all(|p| p.entries_added_counter.is_none()));
    assert_eq!(serde_json::to_value(&plain.partitions[0]).unwrap()["entriesAddedCounter"], Value::Null);
}
