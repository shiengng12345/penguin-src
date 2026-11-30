//! Reading a topic's partitions as messages arrive, through the vendored client's Reader: an
//! exclusive, non-durable subscription per partition that goes when its socket does (Phase 0
//! P0-5: none left after close or a kill, and no other cursor moved). Nothing is acknowledged.
//!
//! The vendored client holds every Reader to caps (its `consumer/limits.rs`, PATCHES.md): the
//! broker's permits, the bytes between the socket and the engine, the queue, the size of a
//! frame, the members of a batch and what an entry decompresses to (decoded here, under a cap,
//! by `decompress::CappedDecoder`). Its Reader client cannot make a topic exist. So here:
//! - the caps are the console's ([`ReaderLimits`]), divided among the partitions;
//! - a lost connection ends that partition's Reader in the client (its own retry is off) and
//!   it is opened again here, from the latest message, under the console's reconnect policy
//!   (5 attempts, 200 ms to 5 s), said as a `Gap`, `RECONNECTED`; a search's partition stops
//!   there instead. A frame above the cap, an overrun, a refused credential or a missing topic
//!   is final;
//! - a lost place is found from the positions themselves: a message at or before the last one
//!   read (the client re-subscribed from its first position), one that skips entries in the
//!   same ledger, or a new ledger first seen past its entry 0 (an unload reloads the topic on a
//!   new ledger) is a `Gap`, `RECONNECTED`, as the console says it;
//! - the caller also checks through Admin that the topic exists before any Reader opens.

use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use futures::future::BoxFuture;
use futures::stream::{self, BoxStream};
use futures::{Stream, StreamExt};
use pulsar::consumer::{InitialPosition, Message as ClientMessage, ReceiveLimits};
use pulsar::error::{ConnectionError, ConsumerError, ServiceDiscoveryError};
use pulsar::proto::MessageIdData;
use pulsar::reader::Reader;
use pulsar::{ConnectionLimits, ConsumerOptions, Pulsar, TokioExecutor};
use tokio::time::Instant;

use super::frames::{EntryRefusal, StateError};
use super::queue::{LiveMessage, Opaque};
use super::search::{read_follows, Position};
use crate::broker::adapters::pulsar::binary::{self, BinaryClientConfig, BinaryError};
use crate::broker::adapters::pulsar::decompress::CappedDecoder;

const MIB: usize = 1024 * 1024;

/// What one live session or search may make the client hold, the console's numbers. Worst case
/// in memory, per Reader: the ingress bytes, the queue bytes, and up to twice the decompressed
/// cap for the entry in hand.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReaderLimits {
    pub max_partitions: u32,
    /// A larger message ends the Reader with [`StateError::ResponseCapped`].
    pub max_frame_bytes: u64,
    /// Message permits the broker holds at one time.
    pub flow_credit: u32,
    /// At least `flow_credit` frames of `max_frame_bytes`, or the client refuses the Reader: a
    /// broker keeping to its permits could otherwise go over.
    pub max_ingress_bytes: usize,
    pub max_queue_messages: u32,
    pub max_queue_bytes: usize,
    pub max_batch_messages: u32,
    pub max_decompressed_bytes: usize,
}

impl Default for ReaderLimits {
    fn default() -> Self {
        Self {
            max_partitions: 16,
            max_frame_bytes: MIB as u64,
            flow_credit: 16,
            max_ingress_bytes: 16 * MIB,
            max_queue_messages: 64,
            max_queue_bytes: 8 * MIB,
            max_batch_messages: 1000,
            max_decompressed_bytes: 4 * MIB,
        }
    }
}

impl ReaderLimits {
    /// A session's limits for this credit; the rest stay the defaults.
    pub fn with_credit(credit: u32) -> Self {
        let defaults = Self::default();
        Self {
            flow_credit: credit,
            // A full credit of the largest frame, or the client refuses the Reader.
            max_ingress_bytes: usize::try_from(
                u64::from(credit).saturating_mul(defaults.max_frame_bytes),
            )
            .unwrap_or(usize::MAX),
            ..defaults
        }
    }

    /// One partition's part of the whole. These limits are for one session however many
    /// partitions it reads, so credit, ingress, queue and the decode cap are divided. A partition
    /// keeps room for one message of the largest frame, or it could read nothing. A set that
    /// does not hold as a whole is left for the client to refuse, not rounded into one that does.
    fn share(&self, partitions: usize) -> Self {
        let parts = u32::try_from(partitions.max(1)).unwrap_or(u32::MAX);
        let frame = usize::try_from(self.max_frame_bytes).unwrap_or(usize::MAX);
        let whole_credit = u64::from(self.flow_credit).saturating_mul(self.max_frame_bytes);
        if parts == 1 || whole_credit > self.max_ingress_bytes as u64 {
            return self.clone();
        }
        let flow_credit = (self.flow_credit / parts).max(1);
        Self {
            flow_credit,
            max_ingress_bytes: (self.max_ingress_bytes / parts as usize)
                .max((flow_credit as usize).saturating_mul(frame)),
            max_queue_messages: (self.max_queue_messages / parts).max(1),
            max_queue_bytes: self.max_queue_bytes / parts as usize,
            max_decompressed_bytes: (self.max_decompressed_bytes / parts as usize)
                .max(frame)
                .min(self.max_decompressed_bytes),
            ..self.clone()
        }
    }

    /// The only place these numbers become the client's. The client checks them against each
    /// other and against the frame cap, and refuses a Reader whose numbers do not hold.
    fn receive_limits(&self) -> ReceiveLimits {
        ReceiveLimits {
            flow_credit: self.flow_credit,
            max_ingress_bytes: self.max_ingress_bytes,
            max_queue_messages: self.max_queue_messages,
            max_queue_bytes: self.max_queue_bytes,
            max_batch_messages: self.max_batch_messages,
            max_decompressed_bytes: self.max_decompressed_bytes,
            decoder: Arc::new(CappedDecoder),
            // Zero: a lost connection ends the client's Reader, and `partition_events` opens a
            // new one under [`ReconnectPolicy`] (live) or ends the partition (search).
            reconnect: pulsar::consumer::ReconnectPolicy {
                max_attempts: 0,
                min_backoff: Duration::ZERO,
                max_backoff: Duration::ZERO,
                stable_after: Duration::ZERO,
            },
        }
    }

    fn connection_limits(&self) -> ConnectionLimits {
        ConnectionLimits {
            max_partitions: self.max_partitions,
            max_frame_bytes: self.max_frame_bytes,
        }
    }
}

#[derive(Debug)]
pub enum ReaderEvent {
    Message(LiveMessage),
    /// Messages were missed on this partition; reading goes on after the hole.
    Gap {
        topic: String,
        reason: StateError,
    },
    /// One entry could not be delivered; the Reader carries on.
    Skipped {
        topic: String,
        refusal: EntryRefusal,
    },
    /// The last event. Every partition has closed, or will as this feed drops.
    Ended(StateError),
}

/// One topic as messages arrive. Dropping it closes every partition's Reader.
#[async_trait::async_trait]
pub trait LiveFeed: Send {
    /// Waits with no timeout, and is safe to cancel. `None` once nothing more can come.
    async fn next(&mut self) -> Option<ReaderEvent>;

    /// Closes this partition's Reader, when a feed has one per partition. Not a seek: nothing
    /// else moves, and a closed Reader takes its non-durable subscription with it.
    fn stop(&mut self, _partition: &str) {}
}

/// A Reader's own name, the same prefix on every partition.
pub fn subscription_name() -> String {
    format!("penguin-live-{}", uuid::Uuid::new_v4())
}

/// How a partition's positions went on: what was last read, and whether that entry was read whole.
#[derive(Default)]
struct Continuity {
    last: Option<(u64, u64, i32)>,
    last_entry_whole: bool,
}

impl Continuity {
    /// `Some` when this message shows that messages were missed before it, and whether to keep it.
    fn place(&mut self, place: (u64, u64, i32), batch_size: u32) -> (bool, bool) {
        let Some(last) = self.last else {
            self.note(place, batch_size);
            return (false, true);
        };
        if place <= last {
            // Read again from an earlier place: the client re-subscribed. What it gives again is not new.
            return (true, false);
        }
        // A new ledger starts at its entry 0: one seen first anywhere else follows a hole. Ledger ids
        // skip numbers, so a whole ledger missed between two reads is the one hole this cannot see.
        let hole = if place.0 == last.0 {
            !read_follows(self.last, self.last_entry_whole, None, place)
        } else {
            !(self.last_entry_whole && place.1 == 0 && place.2 <= 0)
        };
        self.note(place, batch_size);
        (hole, true)
    }

    fn note(&mut self, place: (u64, u64, i32), batch_size: u32) {
        self.last = Some(place);
        self.last_entry_whole = u32::try_from(place.2).map_or(true, |i| i + 1 >= batch_size);
    }
}

fn opaque_reason(metadata: &pulsar::proto::MessageMetadata) -> Option<Opaque> {
    if !metadata.encryption_keys.is_empty() {
        return Some(Opaque::Encrypted);
    }
    let chunks = u32::try_from(metadata.num_chunks_from_msg?).ok()?;
    (chunks > 1).then(|| Opaque::Chunk {
        chunk_id: metadata
            .chunk_id
            .and_then(|chunk_id| u32::try_from(chunk_id).ok()),
        chunks,
    })
}

fn live_message(topic: &str, message: ClientMessage<Vec<u8>>) -> LiveMessage {
    let id = message.message_id.id;
    let batch_size = message
        .message_id
        .batch_size
        .and_then(|size| u32::try_from(size).ok())
        .unwrap_or(1);
    let metadata = message.payload.metadata;
    LiveMessage {
        topic: topic.to_owned(),
        ledger_id: id.ledger_id,
        entry_id: id.entry_id,
        batch_index: id.batch_index,
        batch_size,
        publish_time_ms: metadata.publish_time,
        opaque: opaque_reason(&metadata),
        key: metadata.partition_key.as_deref().map(|key| {
            crate::broker::commands::shown_key(key, metadata.partition_key_b64_encoded())
        }),
        producer_name: metadata.producer_name,
        properties: metadata
            .properties
            .into_iter()
            .map(|property| (property.key, property.value))
            .collect(),
        bytes: message.payload.data,
    }
}

/// An entry the client could not hand over; it says why in the refusal. Anything else that
/// comes as an item is a batch whose layout did not parse.
fn refusal_of(error: &pulsar::Error) -> EntryRefusal {
    match error {
        pulsar::Error::Consumer(ConsumerError::EntryRefused(refusal)) => *refusal,
        _ => EntryRefusal::Corrupt,
    }
}

/// A connection error that another connection would meet again: the broker sent a frame above
/// the cap or more than it was granted, the guard refused the address, or the broker cannot
/// promise not to create the topic.
fn final_connection_error(error: &ConnectionError) -> bool {
    matches!(
        error,
        ConnectionError::FrameTooLarge { .. }
            | ConnectionError::IngressOverrun
            | ConnectionError::GuardRefused(_)
            | ConnectionError::CannotPreventTopicCreation
    )
}

fn connection_error(error: &pulsar::Error) -> Option<&ConnectionError> {
    match error {
        pulsar::Error::Connection(error)
        | pulsar::Error::Consumer(ConsumerError::Connection(error))
        | pulsar::Error::ServiceDiscovery(ServiceDiscoveryError::Connection(error)) => Some(error),
        pulsar::Error::Consumer(ConsumerError::Terminated(reason)) => connection_error(reason),
        _ => None,
    }
}

/// Why a Reader ended for good, as the console says it.
fn ended_by(error: &pulsar::Error) -> StateError {
    match connection_error(error) {
        Some(ConnectionError::FrameTooLarge { limit }) => {
            StateError::ResponseCapped { limit: *limit }
        }
        Some(ConnectionError::IngressOverrun) => {
            StateError::Malformed("the broker sent more than this reader granted".to_owned())
        }
        Some(ConnectionError::GuardRefused(refusal)) => StateError::Refused(refusal.reason.clone()),
        Some(ConnectionError::CannotPreventTopicCreation) => StateError::Refused(
            "this broker cannot look a topic up without the risk of creating it".to_owned(),
        ),
        _ => match error {
            pulsar::Error::Consumer(ConsumerError::Terminated(reason)) => ended_by(reason),
            pulsar::Error::Consumer(ConsumerError::ReaderRefused(why)) => {
                StateError::Refused(format!("no reader was opened: {why}"))
            }
            pulsar::Error::ServiceDiscovery(ServiceDiscoveryError::TooManyPartitions { limit }) => {
                StateError::Refused(format!(
                    "the topic has more partitions than the limit of {limit}"
                ))
            }
            other => reader_failure(other),
        },
    }
}

fn reader_stopped() -> StateError {
    StateError::Unavailable("the reader stopped".to_owned())
}

type ClientReader = Reader<Vec<u8>, TokioExecutor>;

/// Opens the partition's Reader again, from the latest message, under the same name.
pub type Reopen = ReopenWith<ClientReader>;
type ReopenWith<R> = Arc<dyn Fn() -> BoxFuture<'static, Result<R, pulsar::Error>> + Send + Sync>;

/// The console's reconnect policy for a live Reader.
#[derive(Debug, Clone, Copy)]
pub struct ReconnectPolicy {
    pub max_attempts: u32,
    pub min_backoff: Duration,
    pub max_backoff: Duration,
    /// A connection that lasted this long clears the attempt count.
    pub stable_after: Duration,
}

impl Default for ReconnectPolicy {
    fn default() -> Self {
        Self {
            max_attempts: 5,
            min_backoff: Duration::from_millis(200),
            max_backoff: Duration::from_secs(5),
            stable_after: Duration::from_secs(30),
        }
    }
}

impl ReconnectPolicy {
    fn backoff(&self, attempt: u32) -> Duration {
        self.min_backoff
            .saturating_mul(2_u32.saturating_pow(attempt.saturating_sub(1)))
            .min(self.max_backoff)
    }
}

/// The client lost the broker. Its own retry is off, so a Reader's last item says why
/// (`Terminated`); this decides whether a new Reader is worth opening. Any other error an item
/// carries is about one entry, and the Reader goes on.
fn lost_connection(error: &pulsar::Error) -> bool {
    match error {
        pulsar::Error::Consumer(ConsumerError::Terminated(reason)) => recoverable(reason),
        _ => false,
    }
}

/// Whether another connection could do better than the one that ended.
fn recoverable(reason: &pulsar::Error) -> bool {
    if let Some(connection) = connection_error(reason) {
        return !final_connection_error(connection);
    }
    match reason {
        pulsar::Error::ServiceDiscovery(ServiceDiscoveryError::TooManyPartitions { .. }) => false,
        pulsar::Error::ServiceDiscovery(_)
        | pulsar::Error::Authentication(_)
        | pulsar::Error::Executor
        | pulsar::Error::Consumer(ConsumerError::Closed) => true,
        _ => false,
    }
}

/// A last item that ends the Reader for good; not one entry the Reader skips.
fn final_item(error: &pulsar::Error) -> bool {
    matches!(
        error,
        pulsar::Error::Consumer(ConsumerError::Terminated(_) | ConsumerError::ReaderRefused(_))
    )
}

struct PartitionState<R> {
    /// None only while the lost one is gone and the next is opening.
    reader: Option<R>,
    continuity: Continuity,
    attempts: u32,
    connected_at: Instant,
}

/// One partition's events, in order. A lost connection is a `Gap` once the Reader is open again
/// (`reopen`, live only) or the end of this partition. Ends with `Ended`.
fn partition_events<R>(
    topic: String,
    reader: R,
    reopen: Option<(ReopenWith<R>, ReconnectPolicy)>,
) -> BoxStream<'static, ReaderEvent>
where
    R: Stream<Item = Result<ClientMessage<Vec<u8>>, pulsar::Error>> + Unpin + Send + 'static,
{
    let state = Some(PartitionState {
        reader: Some(reader),
        continuity: Continuity::default(),
        attempts: 0,
        connected_at: Instant::now(),
    });
    stream::unfold(state, move |state| {
        let topic = topic.clone();
        let reopen = reopen.clone();
        async move {
            let mut state = state?;
            loop {
                let reader = state.reader.as_mut()?;
                let events = match reader.next().await {
                    None => return Some((vec![ReaderEvent::Ended(reader_stopped())], None)),
                    Some(Err(error)) if lost_connection(&error) => {
                        let Some((reopen, policy)) = &reopen else {
                            return Some((vec![ReaderEvent::Ended(lost())], None));
                        };
                        if state.connected_at.elapsed() >= policy.stable_after {
                            state.attempts = 0;
                        }
                        // The lost Reader goes first: its client would otherwise subscribe again by itself
                        // under the same exclusive name and hold it against the new one (ConsumerBusy).
                        drop(state.reader.take());
                        match reconnect(reopen, policy, &mut state.attempts).await {
                            Some(reader) => {
                                state.reader = Some(reader);
                                state.continuity = Continuity::default();
                                state.connected_at = Instant::now();
                                vec![ReaderEvent::Gap {
                                    topic: topic.clone(),
                                    reason: lost(),
                                }]
                            }
                            None => return Some((vec![ReaderEvent::Ended(lost())], None)),
                        }
                    }
                    Some(Err(error)) if final_item(&error) => {
                        return Some((vec![ReaderEvent::Ended(ended_by(&error))], None));
                    }
                    Some(Err(error)) => vec![ReaderEvent::Skipped {
                        topic: topic.clone(),
                        refusal: refusal_of(&error),
                    }],
                    Some(Ok(message)) => {
                        let message = live_message(&topic, message);
                        let place = (
                            message.ledger_id,
                            message.entry_id,
                            message.batch_index.unwrap_or(-1),
                        );
                        let (gap, keep) = state.continuity.place(place, message.batch_size);
                        let mut events = Vec::with_capacity(2);
                        if gap {
                            events.push(ReaderEvent::Gap {
                                topic: topic.clone(),
                                reason: StateError::Unavailable(
                                    "the reader lost its place".to_owned(),
                                ),
                            });
                        }
                        if keep {
                            events.push(ReaderEvent::Message(message));
                        }
                        if events.is_empty() {
                            continue;
                        }
                        events
                    }
                };
                return Some((events, Some(state)));
            }
        }
    })
    .flat_map(stream::iter)
    .boxed()
}

fn lost() -> StateError {
    StateError::Unavailable("the reader lost its connection".to_owned())
}

/// Opens the Reader again within the policy's attempts, waiting longer each time.
async fn reconnect<R>(
    reopen: &ReopenWith<R>,
    policy: &ReconnectPolicy,
    attempts: &mut u32,
) -> Option<R> {
    while *attempts < policy.max_attempts {
        *attempts += 1;
        tokio::time::sleep(policy.backoff(*attempts)).await;
        if let Ok(reader) = reopen().await {
            return Some(reader);
        }
    }
    None
}

/// Reads no faster than `bytes_per_second`: the next read waits for the last one's cost. A caller
/// not reading stops the Reader asking for more, so this holds the credit back at the broker.
fn paced(
    events: BoxStream<'static, ReaderEvent>,
    bytes_per_second: u64,
) -> BoxStream<'static, ReaderEvent> {
    stream::unfold(
        (events, None::<Instant>),
        move |(mut events, next_read)| async move {
            if let Some(at) = next_read {
                tokio::time::sleep_until(at).await;
            }
            let event = events.next().await?;
            let next_read = match &event {
                ReaderEvent::Message(message) => {
                    let cost = message.held_bytes() as u128 * 1_000_000_000
                        / u128::from(bytes_per_second.max(1));
                    Some(
                        Instant::now()
                            + Duration::from_nanos(u64::try_from(cost).unwrap_or(u64::MAX)),
                    )
                }
                _ => None,
            };
            Some((event, (events, next_read)))
        },
    )
    .boxed()
}

/// Partitions as one feed. Live: one partition ending ends the whole. Search: a partition ending
/// is a `Gap` on it, and the others go on. Fair: each turn starts one further along.
pub struct Feed {
    parts: Vec<(String, BoxStream<'static, ReaderEvent>)>,
    whole: bool,
    turn: usize,
}

impl Feed {
    pub fn new(parts: Vec<(String, BoxStream<'static, ReaderEvent>)>, whole: bool) -> Self {
        Self {
            parts,
            whole,
            turn: 0,
        }
    }
}

/// Its partitions' names only: nothing read is shown.
impl std::fmt::Debug for Feed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Feed")
            .field(
                "partitions",
                &self
                    .parts
                    .iter()
                    .map(|(topic, _)| topic)
                    .collect::<Vec<_>>(),
            )
            .field("whole", &self.whole)
            .finish()
    }
}

impl Stream for Feed {
    type Item = ReaderEvent;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<ReaderEvent>> {
        let this = &mut *self;
        let count = this.parts.len();
        if count == 0 {
            // With nothing left to read it waits, as a quiet topic does.
            return Poll::Pending;
        }
        this.turn = this.turn.wrapping_add(1);
        for step in 0..count {
            let index = (this.turn + step) % count;
            match this.parts[index].1.poll_next_unpin(cx) {
                Poll::Pending => continue,
                Poll::Ready(ended @ (Some(ReaderEvent::Ended(_)) | None)) => {
                    let reason = match ended {
                        Some(ReaderEvent::Ended(reason)) => reason,
                        _ => reader_stopped(),
                    };
                    if this.whole {
                        this.parts.clear();
                        return Poll::Ready(Some(ReaderEvent::Ended(reason)));
                    }
                    let (topic, _) = this.parts.remove(index);
                    return Poll::Ready(Some(ReaderEvent::Gap { topic, reason }));
                }
                Poll::Ready(Some(event)) => return Poll::Ready(Some(event)),
            }
        }
        Poll::Pending
    }
}

#[async_trait::async_trait]
impl LiveFeed for Feed {
    async fn next(&mut self) -> Option<ReaderEvent> {
        StreamExt::next(self).await
    }

    fn stop(&mut self, partition: &str) {
        self.parts.retain(|(topic, _)| topic != partition);
    }
}

fn client_failure(error: BinaryError) -> StateError {
    match error {
        BinaryError::Configuration(reason) | BinaryError::Unsupported(reason) => {
            StateError::Refused(reason.to_owned())
        }
        BinaryError::Authentication(_) | BinaryError::Authorization(_) => {
            StateError::Refused("the broker refused the read credential".to_owned())
        }
        BinaryError::Tls(reason) => StateError::Refused(reason.to_owned()),
        _ => StateError::Unavailable("the broker could not be reached".to_owned()),
    }
}

/// A subscribe the broker answered. Only its kind is kept: no broker text reaches the page.
fn reader_failure(error: &pulsar::Error) -> StateError {
    let words = format!("{error:?}");
    if words.contains("TopicNotFound") {
        StateError::NotFound
    } else if words.contains("AuthenticationError") || words.contains("AuthorizationError") {
        StateError::Refused("the broker refused the read credential".to_owned())
    } else {
        StateError::Unavailable("the reader could not open".to_owned())
    }
}

/// The one place a Reader is made, so the one place to prove it non-durable and capped.
async fn partition_reader(
    client: &Pulsar<TokioExecutor>,
    partition: &str,
    subscription: &str,
    limits: &ReaderLimits,
    options: ConsumerOptions,
) -> Result<ClientReader, pulsar::Error> {
    client
        .reader()
        .with_topic(partition)
        .with_subscription(subscription)
        .with_options(ConsumerOptions {
            durable: Some(false),
            limits: Some(limits.receive_limits()),
            ..options
        })
        .into_reader()
        .await
}

/// Starts reading every partition from now on. The caller has checked that the topic exists:
/// a subscribe could create one.
pub async fn open_live(
    config: &BinaryClientConfig,
    partitions: &[String],
    limits: &ReaderLimits,
    reconnect: ReconnectPolicy,
    open_timeout: Duration,
) -> Result<Feed, StateError> {
    let subscription = subscription_name();
    let open = async {
        let client = binary::reader_client(config, limits.connection_limits())
            .await
            .map_err(client_failure)?;
        let share = limits.share(partitions.len());
        let options = ConsumerOptions::default().with_initial_position(InitialPosition::Latest);
        let mut parts = Vec::with_capacity(partitions.len());
        // One that fails drops the ones already open, which closes them.
        for partition in partitions {
            let reader =
                partition_reader(&client, partition, &subscription, &share, options.clone())
                    .await
                    .map_err(|error| {
                        binary::forget_route_after(config, &error);
                        ended_by(&error)
                    })?;
            let reopen: Reopen = {
                let (client, partition, subscription, share, options, config) = (
                    client.clone(),
                    partition.clone(),
                    subscription.clone(),
                    share.clone(),
                    options.clone(),
                    config.clone(),
                );
                Arc::new(move || {
                    let (client, partition, subscription, share, options, config) = (
                        client.clone(),
                        partition.clone(),
                        subscription.clone(),
                        share.clone(),
                        options.clone(),
                        config.clone(),
                    );
                    Box::pin(async move {
                        // Refused as the first open can be: the path's memory goes the same way.
                        partition_reader(&client, &partition, &subscription, &share, options)
                            .await
                            .inspect_err(|error| binary::forget_route_after(&config, error))
                    })
                })
            };
            let reopen = Some((reopen, reconnect));
            parts.push((
                partition.clone(),
                partition_events(partition.clone(), reader, reopen),
            ));
        }
        Ok(Feed::new(parts, true))
    };
    tokio::time::timeout(open_timeout, open)
        .await
        .map_err(|_| StateError::Unavailable("opening the reader timed out".to_owned()))?
}

/// One Reader per partition, each from its own position, for a search. Never a position past
/// the partition's end: that re-reads everything. A partition refused the first time is asked
/// once more: right after an unload the broker can answer `BadVersionException`. What each one
/// came to is its own answer, in the order given.
pub async fn open_from(
    config: &BinaryClientConfig,
    partitions: &[(String, Position)],
    limits: &ReaderLimits,
    bytes_per_second: u64,
    open_timeout: Duration,
) -> Result<Vec<(String, Result<BoxStream<'static, ReaderEvent>, StateError>)>, StateError> {
    let open = async {
        let client = binary::reader_client(config, limits.connection_limits())
            .await
            .map_err(client_failure)?;
        let share = limits.share(partitions.len());
        let mut opened = Vec::with_capacity(partitions.len());
        for (partition, start) in partitions {
            let options = ConsumerOptions {
                start_message_id: Some(MessageIdData {
                    ledger_id: start.ledger_id,
                    entry_id: start.entry_id.unwrap_or_default(),
                    ..MessageIdData::default()
                }),
                ..ConsumerOptions::default().with_initial_position(InitialPosition::Earliest)
            };
            let subscription = subscription_name();
            let reader =
                match partition_reader(&client, partition, &subscription, &share, options.clone())
                    .await
                {
                    Err(error) if error.to_string().contains("BadVersionException") => {
                        partition_reader(&client, partition, &subscription, &share, options).await
                    }
                    other => other,
                };
            opened.push((
                partition.clone(),
                reader
                    .map(|reader| {
                        paced(
                            partition_events(partition.clone(), reader, None),
                            bytes_per_second,
                        )
                    })
                    .map_err(|error| {
                        binary::forget_route_after(config, &error);
                        ended_by(&error)
                    }),
            ));
        }
        Ok(opened)
    };
    tokio::time::timeout(open_timeout, open)
        .await
        .map_err(|_| StateError::Unavailable("opening the readers timed out".to_owned()))?
}

#[cfg(test)]
#[path = "reader_client_tests.rs"]
pub(crate) mod client_tests;

#[cfg(test)]
mod tests {
    use super::*;

    fn event_stream(events: Vec<ReaderEvent>) -> BoxStream<'static, ReaderEvent> {
        stream::iter(events).chain(stream::pending()).boxed()
    }

    fn message(topic: &str, entry_id: u64) -> ReaderEvent {
        let mut message = super::super::queue::test_message(entry_id, 1);
        message.topic = topic.to_owned();
        ReaderEvent::Message(message)
    }

    #[test]
    fn the_next_entry_or_batch_member_follows_and_a_hole_does_not() {
        let mut plain = Continuity::default();
        assert_eq!(plain.place((7, 1, -1), 1), (false, true), "the first");
        assert_eq!(plain.place((7, 2, -1), 1), (false, true), "the next entry");
        assert_eq!(plain.place((7, 5, -1), 1), (true, true), "entries skipped");
        assert_eq!(
            plain.place((9, 0, -1), 1),
            (false, true),
            "a new ledger's first entry"
        );
        assert_eq!(
            plain.place((12, 3, -1), 1),
            (true, true),
            "a new ledger seen first past its start"
        );
        let mut batch = Continuity::default();
        assert_eq!(batch.place((7, 1, 0), 3), (false, true));
        assert_eq!(batch.place((7, 1, 1), 3), (false, true));
        assert_eq!(
            batch.place((7, 2, 0), 1),
            (true, true),
            "the batch was not read whole"
        );
    }

    /// A client that re-subscribed from its first place gives what was read again: that says
    /// a place was lost, and nothing it gives again is new.
    #[test]
    fn a_place_read_again_is_a_gap_and_is_not_given_twice() {
        let mut read = Continuity::default();
        read.place((7, 1, -1), 1);
        read.place((7, 2, -1), 1);
        assert_eq!(read.place((7, 1, -1), 1), (true, false));
        assert_eq!(read.place((7, 2, -1), 1), (true, false));
        assert_eq!(
            read.place((7, 3, -1), 1),
            (false, true),
            "new again after it"
        );
    }

    /// A Reader stand-in: says what it was given, and counts itself while it lives.
    struct HeldReader {
        said: std::collections::VecDeque<Result<ClientMessage<Vec<u8>>, pulsar::Error>>,
        held: Arc<std::sync::atomic::AtomicUsize>,
    }

    impl HeldReader {
        fn new(
            held: &Arc<std::sync::atomic::AtomicUsize>,
            said: Vec<Result<ClientMessage<Vec<u8>>, pulsar::Error>>,
        ) -> Self {
            held.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Self {
                said: said.into(),
                held: held.clone(),
            }
        }
    }

    impl Drop for HeldReader {
        fn drop(&mut self) {
            self.held.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
        }
    }

    impl Stream for HeldReader {
        type Item = Result<ClientMessage<Vec<u8>>, pulsar::Error>;
        fn poll_next(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Option<Self::Item>> {
            Poll::Ready(self.said.pop_front())
        }
    }

    #[tokio::test]
    async fn a_lost_reader_is_gone_before_its_next_one_opens() {
        use pulsar::error::ConsumerError;
        use std::sync::atomic::{AtomicUsize, Ordering};
        let held = Arc::new(AtomicUsize::new(0));
        let lost = || {
            pulsar::Error::Consumer(ConsumerError::Terminated(Box::new(
                pulsar::Error::Consumer(ConsumerError::Closed),
            )))
        };
        let first = HeldReader::new(&held, vec![Err(lost())]);
        let opens = Arc::new(AtomicUsize::new(0));
        let reopen: ReopenWith<HeldReader> = {
            let (held, opens) = (held.clone(), opens.clone());
            Arc::new(move || {
                let (held, opens) = (held.clone(), opens.clone());
                Box::pin(async move {
                    opens.fetch_add(1, Ordering::SeqCst);
                    // Under the same exclusive name, the broker refuses while the old one still holds it.
                    if held.load(Ordering::SeqCst) > 0 {
                        return Err(pulsar::Error::Consumer(ConsumerError::Closed));
                    }
                    Ok(HeldReader::new(&held, vec![]))
                })
            })
        };
        let policy = ReconnectPolicy {
            min_backoff: Duration::ZERO,
            max_backoff: Duration::ZERO,
            ..ReconnectPolicy::default()
        };
        let events: Vec<_> = partition_events("t".into(), first, Some((reopen, policy)))
            .collect()
            .await;
        assert_eq!(
            opens.load(Ordering::SeqCst),
            1,
            "opened again at the first try"
        );
        assert!(matches!(events[0], ReaderEvent::Gap { .. }), "{events:?}");
        assert!(matches!(events[1], ReaderEvent::Ended(_)), "{events:?}");
        assert_eq!(events.len(), 2);
        assert_eq!(held.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn reconnecting_waits_longer_each_time_up_to_the_most() {
        let policy = ReconnectPolicy::default();
        let waits: Vec<_> = (1..=6)
            .map(|attempt| policy.backoff(attempt).as_millis())
            .collect();
        assert_eq!(waits, [200, 400, 800, 1600, 3200, 5000]);
    }

    #[test]
    fn only_a_lost_broker_reconnects_and_a_bad_entry_is_skipped() {
        // The client's own retry is off, so a lost connection comes as its last item.
        let terminated = |reason: pulsar::Error| {
            pulsar::Error::Consumer(ConsumerError::Terminated(Box::new(reason)))
        };
        let lost = terminated(pulsar::Error::Connection(ConnectionError::Disconnected));
        assert!(lost_connection(&lost) && final_item(&lost));
        assert!(lost_connection(&terminated(pulsar::Error::Consumer(
            ConsumerError::Closed
        ))));
        // An error an item carries is about that entry: a batch whose layout does not parse
        // comes as a decoding error, and the Reader goes on.
        let entry = pulsar::Error::Consumer(ConsumerError::Connection(ConnectionError::Decoding(
            "Error decoding batched messages".into(),
        )));
        assert!(!lost_connection(&entry) && !final_item(&entry));
        assert_eq!(refusal_of(&entry), EntryRefusal::Corrupt);
        // What another connection would meet again ends the Reader, as the console said it.
        let capped = terminated(pulsar::Error::Connection(ConnectionError::FrameTooLarge {
            limit: 1024,
        }));
        assert!(!lost_connection(&capped) && final_item(&capped));
        assert_eq!(
            ended_by(&capped),
            StateError::ResponseCapped { limit: 1024 }
        );
        let overrun = terminated(pulsar::Error::Consumer(ConsumerError::Connection(
            ConnectionError::IngressOverrun,
        )));
        assert!(!lost_connection(&overrun));
        assert!(matches!(ended_by(&overrun), StateError::Malformed(_)));
        let guarded = terminated(pulsar::Error::Connection(ConnectionError::GuardRefused(
            pulsar::GuardRefusal {
                reason: "a token is only sent over an encrypted broker address".into(),
                untrusted_host: None,
            },
        )));
        assert!(!lost_connection(&guarded) && final_item(&guarded));
        assert!(matches!(ended_by(&guarded), StateError::Refused(_)));
        let too_many = terminated(pulsar::Error::ServiceDiscovery(
            ServiceDiscoveryError::TooManyPartitions { limit: 16 },
        ));
        assert!(!lost_connection(&too_many) && final_item(&too_many));
        assert!(matches!(ended_by(&too_many), StateError::Refused(_)));
        // One entry the client could not hand over is skipped, with the client's reason.
        let refused = pulsar::Error::Consumer(ConsumerError::EntryRefused(
            EntryRefusal::DecompressedTooLarge { limit: 9 },
        ));
        assert!(!lost_connection(&refused) && !final_item(&refused));
        assert_eq!(
            refusal_of(&refused),
            EntryRefusal::DecompressedTooLarge { limit: 9 }
        );
        assert_eq!(
            refusal_of(&pulsar::Error::Custom("bad batch".into())),
            EntryRefusal::Corrupt
        );
    }

    #[test]
    fn one_partition_keeps_the_whole_budget() {
        let limits = ReaderLimits::default();
        assert_eq!(limits.share(1), limits);
        assert_eq!(limits.share(0), limits);
    }

    /// A session must hold the same whatever the topic's partition count, and every share must
    /// still be a set the client accepts.
    #[test]
    fn partitions_divide_the_budget_and_each_share_still_holds() {
        let limits = ReaderLimits::default();
        for partitions in [2_usize, 3, 5, 16] {
            let share = limits.share(partitions);
            let parts = partitions as u32;
            assert!(
                share.flow_credit * parts <= limits.flow_credit,
                "{partitions}"
            );
            assert!(
                share.max_ingress_bytes as u64
                    >= u64::from(share.flow_credit) * share.max_frame_bytes,
                "the client refuses a reader whose ingress cannot hold its credit"
            );
            assert!(share.max_ingress_bytes * partitions <= limits.max_ingress_bytes);
            assert!(share.max_queue_bytes * partitions <= limits.max_queue_bytes);
            assert!(share.max_queue_messages * parts <= limits.max_queue_messages);
            assert!(share.max_decompressed_bytes >= MIB);
        }
    }

    #[test]
    fn more_partitions_than_credit_each_still_get_one() {
        let limits = ReaderLimits::default();
        assert_eq!(limits.share(64).flow_credit, 1);
        assert_eq!(limits.share(64).max_queue_messages, 1);
        // The old credit split: the session's credit shared, each partition keeping one.
        assert_eq!(limits.share(3).flow_credit, 5);
    }

    #[test]
    fn a_set_that_does_not_hold_is_left_for_the_client_to_refuse() {
        let limits = ReaderLimits {
            max_ingress_bytes: MIB,
            ..ReaderLimits::default()
        };
        assert_eq!(limits.share(4), limits);
    }

    #[test]
    fn a_session_takes_its_credit_and_an_ingress_that_holds_it() {
        let limits = ReaderLimits::with_credit(4);
        assert_eq!(limits.flow_credit, 4);
        assert_eq!(limits.max_ingress_bytes, 4 * MIB);
        assert_eq!(
            limits.max_queue_messages,
            ReaderLimits::default().max_queue_messages
        );
        // The client's own reconnect is off: this module's policy is the one retry.
        assert_eq!(limits.receive_limits().reconnect.max_attempts, 0);
    }

    #[test]
    fn subscription_names_are_random_and_say_whose_they_are() {
        let (one, two) = (subscription_name(), subscription_name());
        assert!(one.starts_with("penguin-live-") && one != two);
    }

    #[tokio::test]
    async fn live_ends_whole_when_one_partition_ends() {
        let mut feed = Feed::new(
            vec![
                (
                    "a".into(),
                    event_stream(vec![ReaderEvent::Ended(StateError::NotFound)]),
                ),
                ("b".into(), event_stream(Vec::new())),
            ],
            true,
        );
        assert!(matches!(
            LiveFeed::next(&mut feed).await,
            Some(ReaderEvent::Ended(_))
        ));
        assert!(feed.parts.is_empty(), "every partition goes with it");
    }

    #[tokio::test]
    async fn a_search_partition_that_ends_is_a_gap_and_the_others_go_on() {
        let mut feed = Feed::new(
            vec![
                ("a".into(), stream::iter(Vec::new()).boxed()),
                ("b".into(), event_stream(vec![message("b", 1)])),
            ],
            false,
        );
        let mut seen = Vec::new();
        for _ in 0..2 {
            seen.push(LiveFeed::next(&mut feed).await.unwrap());
        }
        assert!(seen
            .iter()
            .any(|event| matches!(event, ReaderEvent::Gap { topic, .. } if topic == "a")));
        assert!(seen
            .iter()
            .any(|event| matches!(event, ReaderEvent::Message(m) if m.topic == "b")));
        feed.stop("b");
        assert!(feed.parts.is_empty());
    }

    /// A busy partition cannot keep the others waiting.
    #[tokio::test]
    async fn every_partition_gets_its_turn() {
        let busy = stream::iter((0..100).map(|entry| message("busy", entry))).boxed();
        let quiet = event_stream(vec![message("quiet", 1)]);
        let mut feed = Feed::new(vec![("busy".into(), busy), ("quiet".into(), quiet)], false);
        let mut first = Vec::new();
        for _ in 0..3 {
            if let Some(ReaderEvent::Message(m)) = LiveFeed::next(&mut feed).await {
                first.push(m.topic);
            }
        }
        assert!(first.iter().any(|topic| topic == "quiet"), "{first:?}");
    }

    #[tokio::test]
    async fn a_paced_partition_waits_for_the_last_read_s_cost() {
        let events = stream::iter((0..3).map(|entry| {
            let mut message = super::super::queue::test_message(entry, 1000);
            message.topic = "t".into();
            ReaderEvent::Message(message)
        }))
        .boxed();
        let mut paced = paced(events, 10_000);
        let start = Instant::now();
        paced.next().await.unwrap();
        paced.next().await.unwrap();
        paced.next().await.unwrap();
        assert!(
            Instant::now() - start >= Duration::from_millis(200),
            "10 000 bytes a second, twice"
        );
    }
}
