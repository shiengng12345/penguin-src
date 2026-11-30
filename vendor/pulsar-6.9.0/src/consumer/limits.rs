//! Penguin patch: what makes a [`crate::reader::Reader`] safe to point at a shared broker.
//!
//! Everything a broker sends is held to a count and a byte cap, every compressed entry
//! is decoded under a cap, and a lost connection is retried a bounded number of times,
//! with a backoff, and reported. Upstream has none of this; a `Consumer` still behaves
//! as upstream. See PATCHES.md.

use std::{
    fmt,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use crate::{
    error::{ConnectionError, ConsumerError, Error, ServiceDiscoveryError},
    message::{
        is_single_batch_frame,
        proto::{CompressionType, ServerError},
        Message, Metadata, Payload,
    },
};

/// Frames a broker may send that use no permit: active-consumer changes, close notices.
const FRAMES_WITHOUT_PERMIT: usize = 16;

/// Why one entry could not be delivered. The reader carries on with the next one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntryRefusal {
    DecompressedTooLarge { limit: u64 },
    Corrupt,
    UnknownCodec,
    BatchTooLarge { limit: u32 },
    /// The decoder panicked or its thread was lost.
    DecoderFailed,
}

impl fmt::Display for EntryRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            EntryRefusal::DecompressedTooLarge { limit } => {
                write!(f, "the entry decompresses to more than {limit} bytes")
            }
            EntryRefusal::Corrupt => write!(f, "the entry could not be decoded"),
            EntryRefusal::UnknownCodec => write!(f, "the entry names an unknown codec"),
            EntryRefusal::BatchTooLarge { limit } => {
                write!(f, "the entry is a batch of more than {limit} messages")
            }
            EntryRefusal::DecoderFailed => write!(f, "decoding the entry did not finish"),
        }
    }
}

/// Decompresses under a cap. It is passed in because this client's own codecs are behind
/// features the build leaves off and read without a limit.
pub trait PayloadDecoder: fmt::Debug + Send + Sync {
    /// `limit` holds even if `declared_size` lies.
    fn decode(
        &self,
        codec: CompressionType,
        declared_size: Option<u32>,
        body: &[u8],
        limit: usize,
    ) -> Result<Vec<u8>, EntryRefusal>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReconnectPolicy {
    /// Consecutive reconnects before the reader ends with the last reason.
    pub max_attempts: u32,
    /// Doubles per attempt, up to `max_backoff`.
    pub min_backoff: Duration,
    pub max_backoff: Duration,
    /// A connection that lasted this long clears the count, so a broker restart a day
    /// does not add up to a failure. A storm's connections never last this long.
    pub stable_after: Duration,
}

/// Every cap of a Reader. It has no default: this client cannot know the decoder, and a
/// Reader without limits is refused.
#[derive(Debug, Clone)]
pub struct ReceiveLimits {
    /// Message permits granted to the broker at any one time.
    pub flow_credit: u32,
    /// Bytes between the connection and the engine.
    pub max_ingress_bytes: usize,
    /// Decoded messages waiting for the caller.
    pub max_queue_messages: u32,
    pub max_queue_bytes: usize,
    pub max_batch_messages: u32,
    pub max_decompressed_bytes: usize,
    pub decoder: Arc<dyn PayloadDecoder>,
    pub reconnect: ReconnectPolicy,
}

impl ReceiveLimits {
    /// The one statement of what the numbers must satisfy; `into_reader` refuses the rest.
    /// `max_frame_bytes` is the client's cap on a frame.
    pub(crate) fn check(&self, max_frame_bytes: u64) -> Result<(), &'static str> {
        if self.flow_credit == 0 || self.max_queue_messages == 0 {
            return Err("its credit and its queue must each hold at least one message");
        }
        // Otherwise a broker keeping to its permits could go over, and be cut off for it.
        let full_credit = u64::from(self.flow_credit).saturating_mul(max_frame_bytes);
        if full_credit > self.max_ingress_bytes as u64 {
            return Err("its ingress must hold a full credit of the client's largest frame");
        }
        Ok(())
    }
}

/// A byte count with a cap. A single item may exceed the cap when nothing else is held,
/// so an item larger than the cap cannot wait forever.
pub(crate) struct ByteBudget {
    used: AtomicUsize,
    cap: usize,
}

impl ByteBudget {
    fn new(cap: usize) -> Self {
        Self {
            used: AtomicUsize::new(0),
            cap,
        }
    }

    pub(crate) fn try_reserve(&self, bytes: usize) -> bool {
        self.used
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |used| {
                (used == 0 || used.saturating_add(bytes) <= self.cap).then(|| used + bytes)
            })
            .is_ok()
    }

    pub(crate) fn release(&self, bytes: usize) {
        self.used.fetch_sub(bytes, Ordering::Relaxed);
    }
}

fn frame_bytes(frame: &Message) -> usize {
    frame.payload.as_ref().map_or(0, Payload::held_bytes)
}

/// Frames the connection has handed over and the engine has not taken. The connection
/// cannot wait, because it also carries pings and replies, so going over is the broker
/// breaking its permits, and it closes the connection.
pub(crate) struct IngressGauge {
    frames: AtomicUsize,
    max_frames: usize,
    bytes: ByteBudget,
}

impl IngressGauge {
    fn new(limits: &ReceiveLimits) -> Self {
        Self {
            frames: AtomicUsize::new(0),
            max_frames: limits.flow_credit as usize + FRAMES_WITHOUT_PERMIT,
            bytes: ByteBudget::new(limits.max_ingress_bytes),
        }
    }

    /// False when this frame goes over a cap. That is final for this gauge: the connection
    /// closes on it, so a refused frame's count is never used again.
    pub(crate) fn admit(&self, frame: &Message) -> bool {
        self.frames.fetch_add(1, Ordering::Relaxed) < self.max_frames
            && self.bytes.try_reserve(frame_bytes(frame))
    }

    pub(crate) fn release(&self, frame: &Message) {
        self.frames.fetch_sub(1, Ordering::Relaxed);
        self.bytes.release(frame_bytes(frame));
    }
}

/// An encrypted body cannot be decoded here, and one chunk of a compressed message is
/// not a compressed message. Both reach the caller as they arrived, for it to label.
fn is_opaque(metadata: &Metadata) -> bool {
    !metadata.encryption_keys.is_empty() || metadata.num_chunks_from_msg.unwrap_or(1) > 1
}

/// Leaves `compression` unset, so the caller's own decoding has nothing left to do.
fn decode(
    decoder: &dyn PayloadDecoder,
    limit: usize,
    mut payload: Payload,
) -> Result<Payload, EntryRefusal> {
    let compression = payload.metadata.compression.take();
    if is_opaque(&payload.metadata) {
        return Ok(payload);
    }
    let codec = compression
        .map_or(Ok(CompressionType::None), CompressionType::try_from)
        .map_err(|_| EntryRefusal::UnknownCodec)?;
    if codec != CompressionType::None {
        let declared = payload.metadata.uncompressed_size;
        payload.data = decoder.decode(codec, declared, &payload.data, limit)?;
    }
    Ok(payload)
}

/// Errors worth another connection. Anything else, such as a refused credential or a
/// frame above the cap, would fail the same way again.
fn may_recover(reason: &Error) -> bool {
    fn server_busy(kind: &Option<ServerError>) -> bool {
        matches!(
            kind,
            Some(
                ServerError::ServiceNotReady
                    | ServerError::ConsumerBusy
                    | ServerError::TooManyRequests
                    | ServerError::MetadataError
                    | ServerError::PersistenceError
            )
        )
    }
    let connection = |error: &ConnectionError| match error {
        ConnectionError::Io(_)
        | ConnectionError::Disconnected
        | ConnectionError::Canceled
        | ConnectionError::Decoding(_) => true,
        ConnectionError::PulsarError(kind, _) => server_busy(kind),
        _ => false,
    };
    match reason {
        Error::Connection(error)
        | Error::Consumer(ConsumerError::Connection(error))
        | Error::ServiceDiscovery(ServiceDiscoveryError::Connection(error)) => connection(error),
        Error::ServiceDiscovery(ServiceDiscoveryError::Query(kind, _)) => server_busy(kind),
        _ => false,
    }
}

/// What the engine holds for a Reader, and what a `Consumer` does without.
pub(crate) struct ReaderPath {
    limits: ReceiveLimits,
    pub(crate) ingress: Arc<IngressGauge>,
    pub(crate) queue_bytes: Arc<ByteBudget>,
    generation: u64,
    reconnects: u32,
    subscribed_at: Instant,
}

impl ReaderPath {
    pub(crate) fn new(limits: ReceiveLimits) -> Self {
        Self {
            ingress: Arc::new(IngressGauge::new(&limits)),
            queue_bytes: Arc::new(ByteBudget::new(limits.max_queue_bytes)),
            limits,
            generation: 0,
            reconnects: 0,
            subscribed_at: Instant::now(),
        }
    }

    pub(crate) fn connection_lost(&mut self) {
        if self.subscribed_at.elapsed() >= self.limits.reconnect.stable_after {
            self.reconnects = 0;
        }
    }

    /// `None` when the reader should stop: the reason will not go away, or the attempts
    /// are used up.
    pub(crate) fn next_reconnect_delay(&mut self, reason: &Error) -> Option<Duration> {
        let policy = &self.limits.reconnect;
        if !may_recover(reason) || self.reconnects >= policy.max_attempts {
            return None;
        }
        let doubled = policy
            .min_backoff
            .saturating_mul(2u32.saturating_pow(self.reconnects));
        self.reconnects += 1;
        // shortcut: no jitter, so many readers of one broker retry together; add it if a
        // real broker restart shows they stampede.
        Some(doubled.min(policy.max_backoff))
    }

    pub(crate) fn generation(&self) -> u64 {
        self.generation
    }

    /// The old subscription's gauge goes with it: the engine drops its frames uncounted.
    pub(crate) fn start_subscription(&mut self) -> Arc<IngressGauge> {
        self.generation += 1;
        self.subscribed_at = Instant::now();
        self.ingress = Arc::new(IngressGauge::new(&self.limits));
        self.ingress.clone()
    }

    /// Owns what it needs, so it can run on a blocking thread.
    pub(crate) fn decoder(
        &self,
    ) -> impl FnOnce(Payload) -> Result<Payload, EntryRefusal> + Send + 'static {
        let decoder = self.limits.decoder.clone();
        let limit = self.limits.max_decompressed_bytes;
        move |payload| decode(decoder.as_ref(), limit, payload)
    }

    /// A count of one does not prove a batch: a batch of one has the batch layout, and a
    /// producer may also set it on a plain message. The count is broker data, so it is
    /// checked before anything is sized by it.
    pub(crate) fn is_batch(&self, payload: &Payload) -> Result<bool, EntryRefusal> {
        if is_opaque(&payload.metadata) {
            return Ok(false);
        }
        let limit = self.limits.max_batch_messages;
        match payload.metadata.num_messages_in_batch {
            None => Ok(false),
            Some(1) => Ok(is_single_batch_frame(&payload.data)),
            Some(count) if count < 1 => Err(EntryRefusal::Corrupt),
            Some(count) if count as u32 > limit => Err(EntryRefusal::BatchTooLarge { limit }),
            Some(_) => Ok(true),
        }
    }
}
