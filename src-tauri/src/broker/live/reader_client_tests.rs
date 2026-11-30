//! `open_live` and the vendored client's Reader against a fake broker: a loopback listener that
//! speaks enough of the protocol, and keeps a broker's permit books, so what the client grants
//! is what is measured. What needs a real broker is in `local_pulsar_tests.rs`.
//!
//! These hold the vendored client's Reader patches (PATCHES.md) to what they promise, on the
//! path the live view and search really take: `binary::reader_client`, `partition_reader` with
//! [`ReaderLimits`], and this module's own reconnect.

use super::*;
use crate::broker::adapters::pulsar::binary::BinaryClientConfig;
use crate::broker::live::queue::{LiveMessage, Opaque};
use prost::Message as _;
use pulsar::consumer::{EntryRefusal, PayloadDecoder};
use pulsar::proto::{
    self, base_command::Type, command_lookup_topic_response::LookupType,
    command_subscribe::SubType, BaseCommand, CommandSubscribe, CompressionType, MessageMetadata,
    ServerError, SingleMessageMetadata,
};
use std::collections::{HashMap, VecDeque};
use std::io::Write;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, Once};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const TOPIC: &str = "persistent://t/ns/orders";
const FRAME_CAP: u64 = 64 * 1024;

fn frame(command: &BaseCommand) -> Vec<u8> {
    let body = command.encode_to_vec();
    let mut out = ((body.len() + 4) as u32).to_be_bytes().to_vec();
    out.extend_from_slice(&(body.len() as u32).to_be_bytes());
    out.extend_from_slice(&body);
    out
}

fn connected_reply() -> BaseCommand {
    BaseCommand {
        r#type: Type::Connected as i32,
        connected: Some(proto::CommandConnected {
            server_version: "fake".to_string(),
            protocol_version: Some(12),
            feature_flags: Some(proto::FeatureFlags {
                supports_get_partitioned_metadata_without_auto_creation: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// Shared with `adapters/pulsar/connection_path_tests.rs`: a process has one logger.
pub(crate) static LOGS: Mutex<String> = Mutex::new(String::new());

struct CaptureLogs;

impl log::Log for CaptureLogs {
    fn enabled(&self, _: &log::Metadata<'_>) -> bool {
        true
    }
    fn log(&self, record: &log::Record<'_>) {
        LOGS.lock()
            .unwrap()
            .push_str(&format!("{}\n", record.args()));
    }
    fn flush(&self) {}
}

/// From here on, every line the process logs, at any level, is in [`LOGS`].
pub(crate) fn capture_logs() {
    static INSTALL: Once = Once::new();
    INSTALL.call_once(|| {
        log::set_boxed_logger(Box::new(CaptureLogs)).unwrap();
        log::set_max_level(log::LevelFilter::Trace);
    });
}

/// What a subscription gets on its first permit, as a broker sends nothing before one.
#[derive(Clone, Copy, PartialEq)]
enum OnFirstPermit {
    Deliver,
    CloseSocket,
    /// Delivers what the permits allow, then closes.
    DeliverThenClose,
    /// Four bytes declaring a frame of nearly 4 GiB. Only those bytes are ever sent.
    DeclareHugeFrame,
    DeclareHugeFrameThenClose,
    /// Delivers what the permits allow and, this long after, declares the huge frame.
    DeliverThenDeclareHugeFrame {
        after: Duration,
    },
    /// Writes messages whatever its permits say, until the client closes.
    IgnorePermits,
}

#[derive(Clone)]
struct Entry {
    metadata: MessageMetadata,
    data: Vec<u8>,
    /// Only a consumer of this topic gets it.
    topic: Option<String>,
}

#[derive(Clone, Default)]
struct Script {
    /// Above zero, the topic reports this many partitions.
    partitions: u32,
    /// One per subscribe, in order; after the last, `Deliver`.
    on_first_permit: Vec<OnFirstPermit>,
    /// Held back until this many subscribes have happened.
    entries_after_subscribes: usize,
    subscribe_error: Option<ServerError>,
    /// The subscribes `subscribe_error` lets through first.
    subscribe_error_after: usize,
    /// A broker from before a lookup could be told not to create: it does not say it can.
    cannot_look_up_without_creating: bool,
}

#[derive(Clone)]
struct FakeBroker {
    port: u16,
    script: Arc<Script>,
    entries: Arc<Mutex<VecDeque<Entry>>>,
    accepted_at: Arc<Mutex<Vec<std::time::Instant>>>,
    closed: Arc<AtomicUsize>,
    acks: Arc<AtomicUsize>,
    delivered: Arc<AtomicUsize>,
    /// Every permit count the client granted.
    flows: Arc<Mutex<Vec<u32>>>,
    /// The most permits any consumer ever held at once.
    peak_permits: Arc<AtomicUsize>,
    subscribes: Arc<Mutex<Vec<CommandSubscribe>>>,
    metadata_lookups: Arc<Mutex<Vec<proto::CommandPartitionedTopicMetadata>>>,
    flood_ended: Arc<AtomicBool>,
}

struct Subscriber {
    topic: String,
    permits: i64,
    action: OnFirstPermit,
}

impl FakeBroker {
    async fn start(script: Script, entries: Vec<Entry>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let broker = Self {
            port: listener.local_addr().unwrap().port(),
            script: Arc::new(script),
            entries: Arc::new(Mutex::new(entries.into())),
            accepted_at: Arc::default(),
            closed: Arc::default(),
            acks: Arc::default(),
            delivered: Arc::default(),
            flows: Arc::default(),
            peak_permits: Arc::default(),
            subscribes: Arc::default(),
            metadata_lookups: Arc::default(),
            flood_ended: Arc::default(),
        };
        let shared = broker.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                shared
                    .accepted_at
                    .lock()
                    .unwrap()
                    .push(std::time::Instant::now());
                let shared = shared.clone();
                tokio::spawn(async move {
                    shared.serve(stream).await;
                    shared.closed.fetch_add(1, Ordering::SeqCst);
                });
            }
        });
        broker
    }

    fn url(&self) -> String {
        format!("pulsar://127.0.0.1:{}", self.port)
    }

    fn accepts(&self) -> usize {
        self.accepted_at.lock().unwrap().len()
    }

    fn next_entry_for(&self, topic: &str) -> Option<Entry> {
        if self.subscribes.lock().unwrap().len() < self.script.entries_after_subscribes {
            return None;
        }
        let mut entries = self.entries.lock().unwrap();
        let index = entries
            .iter()
            .position(|entry| entry.topic.as_deref().is_none_or(|t| t == topic))?;
        entries.remove(index)
    }

    /// Returns when either side closes.
    async fn serve(&self, mut stream: TcpStream) {
        let mut subscribers = HashMap::new();
        let mut entry_id = 0u64;
        while let Ok(size) = stream.read_u32().await {
            let mut buffer = vec![0; size as usize];
            if stream.read_exact(&mut buffer).await.is_err() {
                return;
            }
            let command_size = u32::from_be_bytes(buffer[..4].try_into().unwrap()) as usize;
            let command = BaseCommand::decode(&buffer[4..4 + command_size]).unwrap();
            if !self.answer(&mut stream, command, &mut subscribers).await {
                return;
            }
            for (&consumer_id, subscriber) in subscribers.iter_mut() {
                if !self
                    .deliver(&mut stream, consumer_id, subscriber, &mut entry_id)
                    .await
                {
                    return;
                }
            }
        }
    }

    /// False when the connection should end.
    async fn answer(
        &self,
        stream: &mut TcpStream,
        command: BaseCommand,
        subscribers: &mut HashMap<u64, Subscriber>,
    ) -> bool {
        if let Some(subscribe) = command.subscribe {
            return self.answer_subscribe(stream, subscribe, subscribers).await;
        }
        if let Some(flow) = command.flow {
            self.flows.lock().unwrap().push(flow.message_permits);
            let subscriber = subscribers.get_mut(&flow.consumer_id).unwrap();
            subscriber.permits += i64::from(flow.message_permits);
            self.peak_permits
                .fetch_max(subscriber.permits.max(0) as usize, Ordering::SeqCst);
            return match subscriber.action {
                OnFirstPermit::CloseSocket => false,
                OnFirstPermit::DeclareHugeFrame => {
                    stream.write_all(&u32::MAX.to_be_bytes()).await.is_ok()
                }
                OnFirstPermit::DeclareHugeFrameThenClose => {
                    let _ = stream.write_all(&u32::MAX.to_be_bytes()).await;
                    false
                }
                OnFirstPermit::IgnorePermits => {
                    self.flood(stream, flow.consumer_id).await;
                    false
                }
                OnFirstPermit::Deliver
                | OnFirstPermit::DeliverThenClose
                | OnFirstPermit::DeliverThenDeclareHugeFrame { .. } => true,
            };
        }
        if command.ack.is_some() {
            self.acks.fetch_add(1, Ordering::SeqCst);
            return true;
        }
        if let Some(asked) = &command.partition_metadata {
            self.metadata_lookups.lock().unwrap().push(asked.clone());
        }
        let reply = if command.connect.is_some() && self.script.cannot_look_up_without_creating {
            let mut connected = connected_reply();
            connected.connected.as_mut().unwrap().feature_flags = None;
            Some(connected)
        } else {
            reply_to(&command, self.url(), self.script.partitions)
        };
        match reply {
            Some(reply) => stream.write_all(&frame(&reply)).await.is_ok(),
            None => true,
        }
    }

    async fn answer_subscribe(
        &self,
        stream: &mut TcpStream,
        subscribe: CommandSubscribe,
        subscribers: &mut HashMap<u64, Subscriber>,
    ) -> bool {
        let refused = self
            .script
            .subscribe_error
            .filter(|_| self.subscribes.lock().unwrap().len() >= self.script.subscribe_error_after);
        if let Some(error) = refused {
            let refusal = BaseCommand {
                r#type: Type::Error as i32,
                error: Some(proto::CommandError {
                    request_id: subscribe.request_id,
                    error: error as i32,
                    message: "scripted".to_string(),
                }),
                ..Default::default()
            };
            return stream.write_all(&frame(&refusal)).await.is_ok();
        }
        let action = {
            let mut seen = self.subscribes.lock().unwrap();
            seen.push(subscribe.clone());
            self.script
                .on_first_permit
                .get(seen.len() - 1)
                .copied()
                .unwrap_or(OnFirstPermit::Deliver)
        };
        let success = BaseCommand {
            r#type: Type::Success as i32,
            success: Some(proto::CommandSuccess {
                request_id: subscribe.request_id,
                ..Default::default()
            }),
            ..Default::default()
        };
        let answered = stream.write_all(&frame(&success)).await.is_ok();
        subscribers.insert(
            subscribe.consumer_id,
            Subscriber {
                topic: subscribe.topic,
                permits: 0,
                action,
            },
        );
        answered
    }

    /// Sends what the subscriber's permits allow, and as a real broker does, takes a whole
    /// batch's count off them, even past zero. False when the connection should end.
    async fn deliver(
        &self,
        stream: &mut TcpStream,
        consumer_id: u64,
        subscriber: &mut Subscriber,
        entry_id: &mut u64,
    ) -> bool {
        let closes_after =
            subscriber.action == OnFirstPermit::DeliverThenClose && subscriber.permits > 0;
        let mut sent_any = false;
        while subscriber.permits > 0 {
            let Some(entry) = self.next_entry_for(&subscriber.topic) else {
                break;
            };
            subscriber.permits -=
                i64::from(entry.metadata.num_messages_in_batch.unwrap_or(1).max(1));
            *entry_id += 1;
            if stream
                .write_all(&message_frame(consumer_id, *entry_id, &entry))
                .await
                .is_err()
            {
                return false;
            }
            self.delivered.fetch_add(1, Ordering::SeqCst);
            sent_any = true;
        }
        if let (OnFirstPermit::DeliverThenDeclareHugeFrame { after }, true) =
            (subscriber.action, sent_any)
        {
            tokio::time::sleep(after).await;
            return stream.write_all(&u32::MAX.to_be_bytes()).await.is_ok();
        }
        !closes_after
    }

    async fn flood(&self, stream: &mut TcpStream, consumer_id: u64) {
        let entry = plain(&"x".repeat(1024));
        let mut entry_id = 0;
        loop {
            entry_id += 1;
            let written = stream
                .write_all(&message_frame(consumer_id, entry_id, &entry))
                .await;
            if written.is_err() {
                self.flood_ended.store(true, Ordering::SeqCst);
                return;
            }
            self.delivered.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_micros(200)).await;
        }
    }
}

fn reply_to(command: &BaseCommand, lookup_url: String, partitions: u32) -> Option<BaseCommand> {
    if command.connect.is_some() {
        return Some(connected_reply());
    }
    if let Some(asked) = &command.lookup_topic {
        return Some(BaseCommand {
            r#type: Type::LookupResponse as i32,
            lookup_topic_response: Some(proto::CommandLookupTopicResponse {
                broker_service_url: Some(lookup_url),
                response: Some(LookupType::Connect as i32),
                request_id: asked.request_id,
                authoritative: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        });
    }
    if let Some(asked) = &command.partition_metadata {
        // A named partition is not itself partitioned.
        let partitions = if asked.topic.contains("-partition-") {
            0
        } else {
            partitions
        };
        return Some(BaseCommand {
            r#type: Type::PartitionedMetadataResponse as i32,
            partition_metadata_response: Some(proto::CommandPartitionedTopicMetadataResponse {
                partitions: Some(partitions),
                request_id: asked.request_id,
                response: Some(
                    proto::command_partitioned_topic_metadata_response::LookupType::Success as i32,
                ),
                ..Default::default()
            }),
            ..Default::default()
        });
    }
    if let Some(asked) = &command.close_consumer {
        return Some(BaseCommand {
            r#type: Type::Success as i32,
            success: Some(proto::CommandSuccess {
                request_id: asked.request_id,
                ..Default::default()
            }),
            ..Default::default()
        });
    }
    command.ping.as_ref().map(|_| BaseCommand {
        r#type: Type::Pong as i32,
        pong: Some(proto::CommandPong {}),
        ..Default::default()
    })
}

fn crc32c(data: &[u8]) -> u32 {
    let mut crc = !0u32;
    for byte in data {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = if crc & 1 == 1 {
                (crc >> 1) ^ 0x82F6_3B78
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

fn message_frame(consumer_id: u64, entry_id: u64, entry: &Entry) -> Vec<u8> {
    let command = BaseCommand {
        r#type: Type::Message as i32,
        message: Some(proto::CommandMessage {
            consumer_id,
            message_id: MessageIdData {
                ledger_id: 7,
                entry_id,
                ..Default::default()
            },
            ..Default::default()
        }),
        ..Default::default()
    }
    .encode_to_vec();
    let metadata = entry.metadata.encode_to_vec();
    let mut checked = (metadata.len() as u32).to_be_bytes().to_vec();
    checked.extend_from_slice(&metadata);
    checked.extend_from_slice(&entry.data);
    let mut body = (command.len() as u32).to_be_bytes().to_vec();
    body.extend_from_slice(&command);
    body.extend_from_slice(&[0x0e, 0x01]);
    body.extend_from_slice(&crc32c(&checked).to_be_bytes());
    body.extend_from_slice(&checked);
    let mut out = (body.len() as u32).to_be_bytes().to_vec();
    out.extend_from_slice(&body);
    out
}

fn plain(text: &str) -> Entry {
    Entry {
        metadata: MessageMetadata::default(),
        data: text.as_bytes().to_vec(),
        topic: None,
    }
}

fn batch_member(text: &str) -> Vec<u8> {
    let metadata = SingleMessageMetadata {
        payload_size: text.len() as i32,
        ..Default::default()
    }
    .encode_to_vec();
    let mut out = (metadata.len() as u32).to_be_bytes().to_vec();
    out.extend_from_slice(&metadata);
    out.extend_from_slice(text.as_bytes());
    out
}

fn batch(members: &[&str]) -> Entry {
    Entry {
        metadata: MessageMetadata {
            num_messages_in_batch: Some(members.len() as i32),
            ..Default::default()
        },
        data: members.iter().flat_map(|m| batch_member(m)).collect(),
        topic: None,
    }
}

fn with_batch_count(count: i32) -> Entry {
    Entry {
        metadata: MessageMetadata {
            num_messages_in_batch: Some(count),
            ..Default::default()
        },
        ..plain("not really a batch")
    }
}

fn compressed(codec: CompressionType, declared: Option<u32>, data: Vec<u8>) -> Entry {
    Entry {
        metadata: MessageMetadata {
            compression: Some(codec as i32),
            uncompressed_size: declared,
            ..Default::default()
        },
        data,
        topic: None,
    }
}

fn zlib(data: &[u8]) -> Vec<u8> {
    let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    encoder.write_all(data).unwrap();
    encoder.finish().unwrap()
}

fn zstd(data: &[u8]) -> Vec<u8> {
    ruzstd::encoding::compress_to_vec(data, ruzstd::encoding::CompressionLevel::Fastest)
}

fn snappy_raw(data: &[u8]) -> Vec<u8> {
    snap::raw::Encoder::new().compress_vec(data).unwrap()
}

fn snappy_framed(data: &[u8]) -> Vec<u8> {
    let mut encoder = snap::write::FrameEncoder::new(Vec::new());
    encoder.write_all(data).unwrap();
    encoder.into_inner().unwrap()
}

fn limits() -> ReaderLimits {
    ReaderLimits {
        max_frame_bytes: FRAME_CAP,
        flow_credit: 4,
        max_ingress_bytes: 4 * FRAME_CAP as usize,
        max_queue_messages: 8,
        max_queue_bytes: 1024 * 1024,
        max_batch_messages: 100,
        max_decompressed_bytes: 128 * 1024,
        ..ReaderLimits::default()
    }
}

fn policy() -> ReconnectPolicy {
    ReconnectPolicy {
        max_attempts: 5,
        min_backoff: Duration::from_millis(10),
        max_backoff: Duration::from_millis(40),
        stable_after: Duration::from_secs(60),
    }
}

/// The client config a connection with no token gives the live view.
fn config_for(broker: &FakeBroker) -> BinaryClientConfig {
    BinaryClientConfig {
        broker_url: broker.url(),
        auth_type: "none".to_string(),
        token: None,
        tls_verify: true,
        tls_ca_path: None,
        timeout_ms: 5_000,
    }
}

async fn try_open_with(
    broker: &FakeBroker,
    partitions: &[String],
    limits: &ReaderLimits,
    reconnect: ReconnectPolicy,
) -> Result<Feed, StateError> {
    open_live(
        &config_for(broker),
        partitions,
        limits,
        reconnect,
        Duration::from_secs(5),
    )
    .await
}

async fn try_open(broker: &FakeBroker, limits: &ReaderLimits) -> Result<Feed, StateError> {
    try_open_with(broker, &[TOPIC.to_string()], limits, policy()).await
}

async fn open(broker: &FakeBroker, limits: &ReaderLimits) -> Feed {
    try_open(broker, limits).await.unwrap()
}

fn partition(n: u32) -> String {
    format!("{TOPIC}-partition-{n}")
}

async fn next(reader: &mut Feed) -> ReaderEvent {
    tokio::time::timeout(Duration::from_secs(5), LiveFeed::next(reader))
        .await
        .expect("an event in time")
        .expect("the reader has not ended")
}

async fn next_text(reader: &mut Feed) -> String {
    match next(reader).await {
        ReaderEvent::Message(message) => String::from_utf8(message.bytes).unwrap(),
        other => panic!("expected a message, got {other:?}"),
    }
}

async fn eventually(what: &str, condition: impl Fn() -> bool) {
    for _ in 0..500 {
        if condition() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("never happened: {what}");
}

/// Permits do not depend on an ack.
#[tokio::test]
async fn a_reader_never_acknowledges_and_its_permits_keep_coming() {
    let entries = (0..200).map(|n| plain(&n.to_string())).collect();
    let broker = FakeBroker::start(Script::default(), entries).await;
    let mut reader = open(&broker, &limits()).await;
    for n in 0..200 {
        assert_eq!(next_text(&mut reader).await, n.to_string());
    }
    assert_eq!(broker.acks.load(Ordering::SeqCst), 0);
    let granted: u32 = broker.flows.lock().unwrap().iter().sum();
    assert!(granted >= 200, "granted {granted}");
    assert!(broker.peak_permits.load(Ordering::SeqCst) <= 4);
}

/// Without a cap the client reconnected without end and read nothing. A broker may also close
/// right behind the frame, and the close must not become the reason.
#[tokio::test]
async fn a_frame_above_the_cap_ends_the_reader_with_that_reason_on_one_connection() {
    for huge_frame in [
        OnFirstPermit::DeclareHugeFrame,
        OnFirstPermit::DeclareHugeFrameThenClose,
    ] {
        let script = Script {
            on_first_permit: vec![huge_frame],
            ..Default::default()
        };
        let broker = FakeBroker::start(script, Vec::new()).await;
        let mut reader = open(&broker, &limits()).await;
        match next(&mut reader).await {
            ReaderEvent::Ended(StateError::ResponseCapped { limit }) => {
                assert_eq!(limit, FRAME_CAP)
            }
            other => panic!("{other:?}"),
        }
        assert!(reader.parts.is_empty(), "the end is the end");
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(
            broker.accepts(),
            1,
            "no reconnect after a frame that would return"
        );
    }
}

type RawReader = pulsar::reader::Reader<Vec<u8>, pulsar::TokioExecutor>;

async fn raw_item(reader: &mut RawReader) -> Result<Vec<u8>, pulsar::Error> {
    tokio::time::timeout(Duration::from_secs(5), reader.next())
        .await
        .expect("an item in time")
        .expect("the stream has not ended")
        .map(|message| message.payload.data)
}

fn is_frame_cap_end(item: &Result<Vec<u8>, pulsar::Error>) -> bool {
    let Err(pulsar::Error::Consumer(ConsumerError::Terminated(reason))) = item else {
        return false;
    };
    matches!(
        **reason,
        pulsar::Error::Connection(ConnectionError::FrameTooLarge { limit: FRAME_CAP })
    )
}

/// Partitions share a socket, so its end has one reason and every partition must get it.
/// Upstream handed the reason to the first engine that asked and marked the connection valid
/// again; the next one, needing permits, was told only "disconnected", and retried.
///
/// Here the idle partition 0 asks first, and its report waits behind its full queue.
/// Partition 1 is stuck on its own full queue until it is read, and then needs permits.
/// On more than one thread, so that going back to upstream fails here instead of hanging.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_frame_above_the_cap_ends_every_partition_sharing_the_connection() {
    let entry_for = |n: u32, text: &str| Entry {
        topic: Some(partition(n)),
        ..plain(text)
    };
    let script = Script {
        on_first_permit: vec![
            OnFirstPermit::Deliver,
            OnFirstPermit::DeliverThenDeclareHugeFrame {
                after: Duration::from_millis(300),
            },
        ],
        ..Default::default()
    };
    let mut entries = vec![entry_for(0, "waiting")];
    entries.extend((0..4).map(|n| entry_for(1, &n.to_string())));
    let broker = FakeBroker::start(script, entries).await;
    let client = safe_client(&broker).await;
    let two_in_the_queue = || ConsumerOptions {
        limits: Some(ReceiveLimits {
            max_queue_messages: 2,
            ..receive_limits(Arc::new(NeverCalled))
        }),
        ..Default::default()
    };
    let mut readers = Vec::new();
    for n in 0..2 {
        let reader = client.reader().with_topic(partition(n));
        let reader = reader.with_options(two_in_the_queue());
        readers.push(reader.into_reader::<Vec<u8>>().await.unwrap());
    }
    let [idle, stuck] = &mut readers[..] else {
        unreachable!("two readers");
    };
    // Longer than the frame's delay plus an idle engine's one-second look at its connection.
    tokio::time::sleep(Duration::from_secs(2)).await;

    assert_eq!(raw_item(stuck).await.unwrap(), b"0");
    assert_eq!(raw_item(stuck).await.unwrap(), b"1");
    let end = raw_item(stuck).await;
    assert!(is_frame_cap_end(&end), "{end:?}");
    assert_eq!(raw_item(idle).await.unwrap(), b"waiting");
    let end = raw_item(idle).await;
    assert!(is_frame_cap_end(&end), "{end:?}");
    assert_eq!(broker.accepts(), 1, "a partition reconnected");
}

#[tokio::test]
async fn connections_that_keep_dying_end_the_reader_within_its_attempts_and_with_a_backoff() {
    let script = Script {
        on_first_permit: vec![OnFirstPermit::CloseSocket; 100],
        ..Default::default()
    };
    let broker = FakeBroker::start(script, Vec::new()).await;
    let reconnect = ReconnectPolicy {
        max_attempts: 3,
        min_backoff: Duration::from_millis(30),
        max_backoff: Duration::from_millis(60),
        stable_after: Duration::from_secs(60),
    };
    let mut reader = try_open_with(&broker, &[TOPIC.to_string()], &limits(), reconnect)
        .await
        .unwrap();
    let mut gaps = 0;
    let reason = loop {
        match next(&mut reader).await {
            ReaderEvent::Gap { .. } => gaps += 1,
            ReaderEvent::Ended(reason) => break reason,
            other => panic!("{other:?}"),
        }
    };
    assert!(matches!(reason, StateError::Unavailable(_)), "{reason:?}");
    assert!(gaps <= 3, "{gaps} gaps");
    tokio::time::sleep(Duration::from_millis(200)).await;
    let accepted = broker.accepted_at.lock().unwrap().clone();
    assert!(accepted.len() <= 4, "{} connections", accepted.len());
    for pair in accepted.windows(2) {
        assert!(pair[1] - pair[0] >= Duration::from_millis(30), "no backoff");
    }
}

#[tokio::test]
async fn a_lost_connection_is_reported_as_a_gap_and_reading_resumes_on_a_full_credit() {
    let script = Script {
        on_first_permit: vec![OnFirstPermit::CloseSocket],
        entries_after_subscribes: 2,
        ..Default::default()
    };
    let entries = (0..20).map(|n| plain(&n.to_string())).collect();
    let broker = FakeBroker::start(script, entries).await;
    let mut reader = open(&broker, &limits()).await;
    match next(&mut reader).await {
        ReaderEvent::Gap { topic, .. } => assert_eq!(topic, TOPIC),
        other => panic!("{other:?}"),
    }
    for n in 0..20 {
        assert_eq!(next_text(&mut reader).await, n.to_string());
    }
    assert_eq!(broker.accepts(), 2);
    assert!(broker.peak_permits.load(Ordering::SeqCst) <= 4);
}

/// Otherwise a broker restarting once a day would end a reader that had run for a week.
#[tokio::test]
async fn a_connection_that_lasted_clears_the_attempt_count() {
    let script = Script {
        on_first_permit: vec![OnFirstPermit::CloseSocket; 3],
        entries_after_subscribes: 4,
        ..Default::default()
    };
    let broker = FakeBroker::start(script, vec![plain("after three losses")]).await;
    let reconnect = ReconnectPolicy {
        max_attempts: 1,
        stable_after: Duration::ZERO,
        ..policy()
    };
    let mut reader = try_open_with(&broker, &[TOPIC.to_string()], &limits(), reconnect)
        .await
        .unwrap();
    loop {
        match next(&mut reader).await {
            ReaderEvent::Gap { .. } => {}
            ReaderEvent::Message(message) => {
                assert_eq!(message.bytes, b"after three losses");
                break;
            }
            other => panic!("{other:?}"),
        }
    }
}

/// Frames still on their way from a lost connection used up permits of that connection.
/// Counted against the new one, they would grant the broker more than the credit.
#[tokio::test]
async fn frames_of_a_lost_connection_do_not_over_grant_the_new_one() {
    let script = Script {
        on_first_permit: vec![OnFirstPermit::DeliverThenClose],
        ..Default::default()
    };
    let entries = (0..40).map(|n| plain(&n.to_string())).collect();
    let broker = FakeBroker::start(script, entries).await;
    let mut reader = open(&broker, &limits()).await;
    let mut gaps = 0;
    let mut messages = 0;
    while messages + gaps < 41 - 4 {
        match next(&mut reader).await {
            ReaderEvent::Gap { .. } => gaps += 1,
            ReaderEvent::Message(_) => messages += 1,
            other => panic!("{other:?}"),
        }
    }
    assert_eq!(gaps, 1);
    assert!(broker.peak_permits.load(Ordering::SeqCst) <= 4);
}

/// One connection carries every partition, so the first engine to see the error takes it and
/// the others find it gone. Each must come back anyway.
#[tokio::test]
async fn every_partition_on_a_lost_connection_comes_back() {
    let script = Script {
        partitions: 3,
        on_first_permit: vec![
            OnFirstPermit::Deliver,
            OnFirstPermit::Deliver,
            OnFirstPermit::CloseSocket,
        ],
        entries_after_subscribes: 6,
        ..Default::default()
    };
    let entries = (0..3)
        .map(|n| Entry {
            topic: Some(partition(n)),
            ..plain(&n.to_string())
        })
        .collect();
    let broker = FakeBroker::start(script, entries).await;
    let names: Vec<String> = (0..3).map(partition).collect();
    let mut reader = try_open_with(&broker, &names, &limits(), policy())
        .await
        .unwrap();
    let mut gaps = 0;
    let mut received = Vec::new();
    while received.len() < 3 {
        match next(&mut reader).await {
            ReaderEvent::Gap { .. } => gaps += 1,
            ReaderEvent::Message(message) => {
                assert_eq!(
                    message.topic,
                    partition(String::from_utf8_lossy(&message.bytes).parse().unwrap())
                );
                received.push(message.bytes);
            }
            other => panic!("{other:?}"),
        }
    }
    assert_eq!(gaps, 3);
    received.sort();
    assert_eq!(received, [b"0", b"1", b"2"]);
}

/// The channel from the connection cannot wait, so this cap is what holds a broker that
/// ignores its permits, even when nobody is reading.
#[tokio::test]
async fn a_broker_ignoring_its_permits_is_cut_off_at_the_ingress_cap() {
    let script = Script {
        on_first_permit: vec![OnFirstPermit::IgnorePermits],
        ..Default::default()
    };
    let broker = FakeBroker::start(script, Vec::new()).await;
    let mut reader = open(&broker, &limits()).await;
    let flood_ended = broker.flood_ended.clone();
    eventually("the client closes the flood", move || {
        flood_ended.load(Ordering::SeqCst)
    })
    .await;
    let mut messages = 0;
    let reason = loop {
        match next(&mut reader).await {
            ReaderEvent::Message(_) => messages += 1,
            ReaderEvent::Ended(reason) => break reason,
            other => panic!("{other:?}"),
        }
    };
    assert!(matches!(reason, StateError::Malformed(_)), "{reason:?}");
    // The credit plus the frames that use no permit, plus the queue and the one in the engine's hands.
    assert!(messages <= 4 + 16 + 8 + 1, "held {messages}");
    assert_eq!(broker.accepts(), 1);
}

async fn delivered_settles(broker: &FakeBroker) -> usize {
    let mut seen = broker.delivered.load(Ordering::SeqCst);
    loop {
        tokio::time::sleep(Duration::from_millis(200)).await;
        let now = broker.delivered.load(Ordering::SeqCst);
        if now == seen {
            return now;
        }
        seen = now;
    }
}

#[tokio::test]
async fn a_caller_that_stops_reading_stops_the_permits_at_the_queue_count() {
    let entries = (0..30).map(|n| plain(&n.to_string())).collect();
    let broker = FakeBroker::start(Script::default(), entries).await;
    let tight = ReaderLimits {
        flow_credit: 2,
        max_ingress_bytes: 2 * FRAME_CAP as usize,
        max_queue_messages: 3,
        ..limits()
    };
    let mut reader = open(&broker, &tight).await;
    let held = delivered_settles(&broker).await;
    assert!(
        held <= 3 + 1 + 2,
        "the broker sent {held} with nobody reading"
    );
    for n in 0..30 {
        assert_eq!(next_text(&mut reader).await, n.to_string(), "nothing lost");
    }
}

#[tokio::test]
async fn a_caller_that_stops_reading_stops_the_permits_at_the_queue_bytes() {
    let entries: Vec<Entry> = (0..30).map(|_| plain(&"x".repeat(1024))).collect();
    let broker = FakeBroker::start(Script::default(), entries).await;
    let tight = ReaderLimits {
        flow_credit: 2,
        max_ingress_bytes: 2 * FRAME_CAP as usize,
        max_queue_messages: 1000,
        max_queue_bytes: 3 * 1024,
        ..limits()
    };
    let mut reader = open(&broker, &tight).await;
    let held = delivered_settles(&broker).await;
    assert!(
        held <= 3 + 1 + 2,
        "the broker sent {held} with nobody reading"
    );
    for _ in 0..30 {
        assert_eq!(next_text(&mut reader).await.len(), 1024, "nothing lost");
    }
}

/// A batch uses its whole count of permits, past zero, while it is one frame.
#[tokio::test]
async fn a_batch_larger_than_the_credit_neither_stalls_the_flow_nor_over_grants() {
    let members = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];
    let entries = vec![batch(&members), plain("after the batch")];
    let broker = FakeBroker::start(Script::default(), entries).await;
    let mut reader = open(&broker, &limits()).await;
    for (index, text) in members.iter().enumerate() {
        match next(&mut reader).await {
            ReaderEvent::Message(message) => {
                assert_eq!(message.bytes, text.as_bytes());
                assert_eq!(message.batch_index, Some(index as i32));
            }
            other => panic!("{other:?}"),
        }
    }
    assert_eq!(next_text(&mut reader).await, "after the batch");
    assert!(broker.peak_permits.load(Ordering::SeqCst) <= 4);
}

/// The count is any producer's to write. Too large it would size an allocation and a grant;
/// negative it would add credit and stop the flow.
#[tokio::test]
async fn a_batch_count_out_of_range_skips_the_entry_and_reading_continues() {
    for (count, refusal) in [
        (i32::MAX, EntryRefusal::BatchTooLarge { limit: 100 }),
        (101, EntryRefusal::BatchTooLarge { limit: 100 }),
        (0, EntryRefusal::Corrupt),
        (-100, EntryRefusal::Corrupt),
    ] {
        let mut entries = vec![with_batch_count(count)];
        entries.extend((0..20).map(|n| plain(&n.to_string())));
        let broker = FakeBroker::start(Script::default(), entries).await;
        let mut reader = open(&broker, &limits()).await;
        match next(&mut reader).await {
            ReaderEvent::Skipped { refusal: seen, .. } => assert_eq!(seen, refusal, "{count}"),
            other => panic!("{count}: {other:?}"),
        }
        for n in 0..20 {
            assert_eq!(next_text(&mut reader).await, n.to_string(), "{count}");
        }
        assert!(broker.peak_permits.load(Ordering::SeqCst) <= 4, "{count}");
    }
}

#[tokio::test]
async fn a_batch_whose_layout_does_not_parse_skips_the_entry_and_reading_continues() {
    let entries = vec![with_batch_count(2), plain("next")];
    let broker = FakeBroker::start(Script::default(), entries).await;
    let mut reader = open(&broker, &limits()).await;
    match next(&mut reader).await {
        ReaderEvent::Skipped { refusal, .. } => assert_eq!(refusal, EntryRefusal::Corrupt),
        other => panic!("{other:?}"),
    }
    assert_eq!(next_text(&mut reader).await, "next");
}

/// The count decides how many members are parsed, never the bytes: a producer cannot get more
/// messages out of an entry than it declared, however many it packed in.
#[tokio::test]
async fn an_entry_holding_more_members_than_it_declares_yields_only_the_declared_count() {
    let many: Vec<String> = (0..5000).map(|n| n.to_string()).collect();
    let many: Vec<&str> = many.iter().map(String::as_str).collect();
    let packed = batch(&many).data;
    let declaring = |count: i32| Entry {
        metadata: MessageMetadata {
            compression: Some(CompressionType::Zlib as i32),
            uncompressed_size: Some(packed.len() as u32),
            num_messages_in_batch: Some(count),
            ..Default::default()
        },
        data: zlib(&packed),
        topic: None,
    };
    let entries = vec![declaring(2), declaring(1), plain("after")];
    let broker = FakeBroker::start(Script::default(), entries).await;
    let mut reader = open(&broker, &limits()).await;
    assert_eq!(next_text(&mut reader).await, "0");
    assert_eq!(next_text(&mut reader).await, "1");
    // Not one member's layout, so the whole body is one plain message, under the cap.
    assert_eq!(next_text(&mut reader).await.len(), packed.len());
    assert_eq!(next_text(&mut reader).await, "after");
}

/// A count of one proves nothing: a batch of one has the layout, a plain message does not.
#[tokio::test]
async fn a_count_of_one_reads_a_batch_of_one_and_a_plain_message_alike() {
    let entries = vec![with_batch_count(1), batch(&["the only member"])];
    let broker = FakeBroker::start(Script::default(), entries).await;
    let mut reader = open(&broker, &limits()).await;
    assert_eq!(next_text(&mut reader).await, "not really a batch");
    assert_eq!(next_text(&mut reader).await, "the only member");
}

/// As built, the client's own codecs are off: every compressed message is decoded here.
#[tokio::test]
async fn every_codec_decodes_with_the_features_as_built() {
    let body = "the same words again ".repeat(200);
    let declared = Some(body.len() as u32);
    let bytes = body.as_bytes();
    let framed = compressed(CompressionType::Snappy, declared, snappy_framed(bytes));
    let entries = vec![
        compressed(
            CompressionType::Lz4,
            declared,
            lz4_flex::block::compress(bytes),
        ),
        compressed(CompressionType::Zlib, declared, zlib(bytes)),
        compressed(CompressionType::Zstd, declared, zstd(bytes)),
        compressed(CompressionType::Snappy, declared, snappy_raw(bytes)),
        framed,
    ];
    let broker = FakeBroker::start(Script::default(), entries).await;
    let mut reader = open(&broker, &limits()).await;
    for _ in 0..5 {
        assert_eq!(next_text(&mut reader).await, body);
    }
}

#[tokio::test]
async fn a_compressed_batch_decodes_before_it_splits() {
    let batch_bytes = batch(&["one", "two"]);
    let entry = Entry {
        metadata: MessageMetadata {
            compression: Some(CompressionType::Zlib as i32),
            uncompressed_size: Some(batch_bytes.data.len() as u32),
            num_messages_in_batch: Some(2),
            ..Default::default()
        },
        data: zlib(&batch_bytes.data),
        topic: None,
    };
    let broker = FakeBroker::start(Script::default(), vec![entry]).await;
    let mut reader = open(&broker, &limits()).await;
    assert_eq!(next_text(&mut reader).await, "one");
    assert_eq!(next_text(&mut reader).await, "two");
}

/// A small frame that expands without limit, and a size header that lies about it.
#[tokio::test]
async fn an_entry_decompressing_above_the_cap_is_skipped_and_reading_continues() {
    let bomb = vec![0u8; 512 * 1024];
    let entries = vec![
        compressed(
            CompressionType::Lz4,
            Some(512 * 1024),
            lz4_flex::block::compress(&bomb),
        ),
        compressed(CompressionType::Zlib, Some(10), zlib(&bomb)),
        compressed(CompressionType::Zstd, None, zstd(&bomb)),
        compressed(CompressionType::Snappy, None, snappy_raw(&bomb)),
        compressed(CompressionType::Snappy, Some(10), snappy_framed(&bomb)),
        plain("next"),
    ];
    let broker = FakeBroker::start(Script::default(), entries).await;
    let mut reader = open(&broker, &limits()).await;
    for _ in 0..5 {
        match next(&mut reader).await {
            ReaderEvent::Skipped { refusal, .. } => assert!(
                matches!(
                    refusal,
                    EntryRefusal::DecompressedTooLarge { limit: 131_072 }
                ),
                "{refusal:?}"
            ),
            other => panic!("{other:?}"),
        }
    }
    assert_eq!(next_text(&mut reader).await, "next");
}

/// Neither an encrypted body nor one chunk can be decoded here; they are labelled.
#[tokio::test]
async fn encrypted_and_chunked_entries_arrive_as_they_are_and_labelled() {
    let encrypted = Entry {
        metadata: MessageMetadata {
            compression: Some(CompressionType::Lz4 as i32),
            encryption_keys: vec![proto::EncryptionKeys {
                key: "k".to_string(),
                value: vec![1],
                metadata: Vec::new(),
            }],
            ..Default::default()
        },
        ..plain("cipher bytes")
    };
    let chunk = Entry {
        metadata: MessageMetadata {
            compression: Some(CompressionType::Zlib as i32),
            num_chunks_from_msg: Some(3),
            chunk_id: Some(1),
            ..Default::default()
        },
        ..plain("one chunk")
    };
    let broker = FakeBroker::start(Script::default(), vec![encrypted, chunk]).await;
    let mut reader = open(&broker, &limits()).await;
    let ReaderEvent::Message(first) = next(&mut reader).await else {
        panic!("expected a message");
    };
    assert_eq!(first.bytes, b"cipher bytes");
    assert_eq!(first.opaque, Some(Opaque::Encrypted));
    let ReaderEvent::Message(second) = next(&mut reader).await else {
        panic!("expected a message");
    };
    assert_eq!(second.bytes, b"one chunk");
    assert_eq!(
        second.opaque,
        Some(Opaque::Chunk {
            chunk_id: Some(1),
            chunks: 3
        })
    );
}

/// What makes this a look at a topic and not a consumer of it. The partitions come named (the
/// live view lists them through Admin), so each lookup is of a partition, and none may create.
#[tokio::test]
async fn each_partition_gets_a_non_durable_exclusive_subscription_that_creates_no_topic() {
    let script = Script {
        partitions: 3,
        ..Default::default()
    };
    let broker = FakeBroker::start(script, Vec::new()).await;
    let names: Vec<String> = (0..3).map(partition).collect();
    let _reader = try_open_with(&broker, &names, &limits(), policy())
        .await
        .unwrap();
    let seen = broker.subscribes.lock().unwrap().clone();
    let mut topics: Vec<&str> = seen.iter().map(|s| s.topic.as_str()).collect();
    topics.sort();
    assert_eq!(topics, names);
    let subscription = &seen[0].subscription;
    let uuid = subscription.strip_prefix("penguin-live-").unwrap();
    assert!(uuid::Uuid::parse_str(uuid).is_ok(), "{uuid}");
    for subscribe in &seen {
        assert_eq!(&subscribe.subscription, subscription);
        assert_eq!(subscribe.durable, Some(false));
        assert_eq!(subscribe.sub_type, SubType::Exclusive as i32);
        assert_eq!(subscribe.force_topic_creation, Some(false));
        assert_eq!(
            subscribe.initial_position,
            Some(proto::command_subscribe::InitialPosition::Latest as i32)
        );
    }
    // Admin named the partitions, so no partition count is asked; a lookup this client does
    // make (here, of the parent) tells the broker not to create the topic.
    assert!(broker.metadata_lookups.lock().unwrap().is_empty());
    let client = safe_client(&broker).await;
    assert_eq!(
        client.lookup_partitioned_topic(TOPIC).await.unwrap().len(),
        3
    );
    let lookups = broker.metadata_lookups.lock().unwrap();
    assert_eq!(lookups.len(), 1);
    assert_eq!(lookups[0].metadata_auto_creation_enabled, Some(false));
}

#[tokio::test]
async fn a_missing_topic_is_not_found_and_a_refused_credential_is_refused() {
    for (error, expected) in [
        (ServerError::TopicNotFound, StateError::NotFound),
        (
            ServerError::AuthorizationError,
            StateError::Refused("the broker refused the read credential".to_string()),
        ),
    ] {
        let script = Script {
            subscribe_error: Some(error),
            ..Default::default()
        };
        let broker = FakeBroker::start(script, Vec::new()).await;
        assert_eq!(try_open(&broker, &limits()).await.err(), Some(expected));
    }
}

/// A Reader refused as not served here (`ServiceNotReady`: a broker the route reached behind a service address that
/// does not route by name) clears the path's route memory, as a send does (`binary::forget_route_after`).
#[tokio::test]
async fn a_reader_refused_as_not_served_clears_the_route_memory() {
    let script = Script {
        subscribe_error: Some(ServerError::ServiceNotReady),
        ..Default::default()
    };
    let broker = FakeBroker::start(script, Vec::new()).await;
    let memory = binary::route_memory(&config_for(&broker));
    memory.record_at("pb1.example.invalid:6651", true, std::time::Instant::now());
    assert!(try_open(&broker, &limits()).await.is_err());
    assert!(!memory.needed_at("pb1.example.invalid:6651", std::time::Instant::now()));
}

/// The same refusal of a Reader opened again after a lost connection clears it too: each open is an operation.
#[tokio::test]
async fn a_reader_reopened_and_refused_as_not_served_clears_the_route_memory() {
    let script = Script {
        on_first_permit: vec![OnFirstPermit::CloseSocket],
        subscribe_error: Some(ServerError::ServiceNotReady),
        subscribe_error_after: 1,
        ..Default::default()
    };
    let broker = FakeBroker::start(script, Vec::new()).await;
    let memory = binary::route_memory(&config_for(&broker));
    let mut reader = open(&broker, &limits()).await;
    memory.record_at("pb1.example.invalid:6651", true, std::time::Instant::now());
    // The connection is lost at once and every reopen is refused, until the reader gives up.
    while !matches!(next(&mut reader).await, ReaderEvent::Ended(_)) {}
    assert!(broker.accepts() > 1, "it was opened again");
    assert!(!memory.needed_at("pb1.example.invalid:6651", std::time::Instant::now()));
}

#[tokio::test]
async fn more_partitions_than_the_limit_are_refused_before_any_subscribe() {
    let script = Script {
        partitions: 17,
        ..Default::default()
    };
    let broker = FakeBroker::start(script, Vec::new()).await;
    let error = try_open(&broker, &limits()).await.unwrap_err();
    assert!(
        matches!(&error, StateError::Refused(why) if why.contains("partitions")),
        "{error:?}"
    );
    assert!(broker.subscribes.lock().unwrap().is_empty());
}

/// The rule is the client's own (`ReceiveLimits::check`), so it is stated once.
#[tokio::test]
async fn limits_an_honest_broker_could_trip_are_refused_before_any_subscribe() {
    let broker = FakeBroker::start(Script::default(), Vec::new()).await;
    for limits in [
        ReaderLimits {
            max_ingress_bytes: 4 * FRAME_CAP as usize - 1,
            ..limits()
        },
        ReaderLimits {
            flow_credit: 0,
            ..limits()
        },
        ReaderLimits {
            max_queue_messages: 0,
            ..limits()
        },
    ] {
        let error = try_open(&broker, &limits).await.unwrap_err();
        assert!(
            matches!(&error, StateError::Refused(why) if why.starts_with("no reader was opened")),
            "{error:?}"
        );
    }
    assert!(broker.subscribes.lock().unwrap().is_empty());
}

fn receive_limits(decoder: Arc<dyn PayloadDecoder>) -> ReceiveLimits {
    ReceiveLimits {
        decoder,
        ..limits().receive_limits()
    }
}

#[derive(Debug)]
struct NeverCalled;

impl PayloadDecoder for NeverCalled {
    fn decode(
        &self,
        _: CompressionType,
        _: Option<u32>,
        _: &[u8],
        _: usize,
    ) -> Result<Vec<u8>, EntryRefusal> {
        unreachable!("no entry is compressed")
    }
}

const CAPPED_FRAMES: ConnectionLimits = ConnectionLimits {
    max_partitions: 16,
    max_frame_bytes: FRAME_CAP,
};

/// The client the live view builds, for tests that need the client's own Reader.
async fn safe_client(broker: &FakeBroker) -> Pulsar<TokioExecutor> {
    binary::reader_client(&config_for(broker), CAPPED_FRAMES)
        .await
        .unwrap()
}

/// The gate is the client's, so no caller of it can build a Reader that could create a topic
/// or hold without bound. Each refusal comes before anything is asked of the broker.
#[tokio::test]
async fn the_client_refuses_a_reader_that_could_create_a_topic_or_hold_without_bound() {
    let broker = FakeBroker::start(Script::default(), Vec::new()).await;
    let builder = || Pulsar::builder(broker.url(), TokioExecutor);
    let with_limits = || ConsumerOptions {
        limits: Some(receive_limits(Arc::new(NeverCalled))),
        ..Default::default()
    };
    let may_create = builder().with_limits(CAPPED_FRAMES);
    let no_frame_cap = builder().never_create_topics();
    let safe = builder().never_create_topics().with_limits(CAPPED_FRAMES);
    for (client, options, why) in [
        (may_create, with_limits(), "its client may create topics"),
        (no_frame_cap, with_limits(), "its ingress must hold"),
        (safe, ConsumerOptions::default(), "it has no ReceiveLimits"),
    ] {
        let client = client.build().await.unwrap();
        let reader = client.reader().with_topic(TOPIC).with_options(options);
        let refused = reader.into_reader::<Vec<u8>>().await.err().unwrap();
        assert!(
            matches!(
                &refused,
                pulsar::Error::Consumer(ConsumerError::ReaderRefused(said)) if said.contains(why)
            ),
            "{why}: {refused:?}"
        );
    }
    assert!(broker.metadata_lookups.lock().unwrap().is_empty());
    assert!(broker.subscribes.lock().unwrap().is_empty());
}

/// A broker from before the field existed would ignore it and could create the topic.
#[tokio::test]
async fn a_broker_that_cannot_look_up_without_creating_is_not_asked() {
    let script = Script {
        cannot_look_up_without_creating: true,
        ..Default::default()
    };
    let broker = FakeBroker::start(script, Vec::new()).await;
    let error = try_open(&broker, &limits()).await.unwrap_err();
    assert!(
        matches!(&error, StateError::Refused(why) if why.contains("creating")),
        "{error:?}"
    );
    assert!(broker.metadata_lookups.lock().unwrap().is_empty());
    assert!(broker.subscribes.lock().unwrap().is_empty());
}

#[tokio::test]
async fn dropping_the_reader_closes_its_socket() {
    let broker = FakeBroker::start(Script::default(), Vec::new()).await;
    let reader = open(&broker, &limits()).await;
    drop(reader);
    let closed = broker.closed.clone();
    eventually("the socket closes", move || {
        closed.load(Ordering::SeqCst) == 1
    })
    .await;
}

/// A token only ever travels over TLS: refused before any socket.
#[tokio::test]
async fn a_read_token_over_plaintext_is_refused_before_any_socket() {
    let broker = FakeBroker::start(Script::default(), Vec::new()).await;
    let config = BinaryClientConfig {
        auth_type: "jwt".to_string(),
        token: Some("read-token-value".to_string()),
        ..config_for(&broker)
    };
    let error = open_live(
        &config,
        &[TOPIC.to_string()],
        &limits(),
        policy(),
        Duration::from_secs(5),
    )
    .await
    .unwrap_err();
    assert!(matches!(error, StateError::Refused(_)), "{error:?}");
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(broker.accepts(), 0);
}

#[test]
fn a_message_debug_shows_its_place_and_size_but_not_its_body() {
    let text = format!(
        "{:?}",
        LiveMessage {
            topic: TOPIC.to_string(),
            ledger_id: 1,
            entry_id: 2,
            batch_index: None,
            batch_size: 1,
            publish_time_ms: 0,
            producer_name: "p".to_string(),
            key: Some("key-value".to_string()),
            properties: vec![("k".to_string(), "property-value".to_string())],
            bytes: b"body-value".to_vec(),
            opaque: None,
        }
    );
    for secret in ["key-value", "property-value", "body-value"] {
        assert!(!text.contains(secret), "{text}");
    }
}

const BODY_MARKER: &[u8] = b"penguin-body-marker-5b1e";

/// The marker as text, and as the list of numbers a byte slice's Debug prints.
fn marker_renderings() -> [String; 2] {
    let numbers: Vec<String> = BODY_MARKER.iter().map(u8::to_string).collect();
    [
        String::from_utf8(BODY_MARKER.to_vec()).unwrap(),
        numbers.join(", "),
    ]
}

/// A message body is never logged. The client logs every error a consumer polls, and
/// upstream's parse error printed the bytes it stopped at, so a batch that did not parse put its
/// bodies in a log line. Three ways a batch can fail to parse.
#[tokio::test]
async fn a_batch_that_does_not_parse_puts_none_of_its_bytes_in_an_error_or_a_log_line() {
    capture_logs();
    let negative_payload_size = SingleMessageMetadata {
        payload_size: -1,
        ..Default::default()
    }
    .encode_to_vec();
    let mut negative = (negative_payload_size.len() as u32).to_be_bytes().to_vec();
    negative.extend_from_slice(&negative_payload_size);
    let bodies = [
        ("a member's length is past the end", vec![0xff; 4]),
        (
            "a member's metadata is not protobuf",
            vec![0, 0, 0, 2, 0xff, 0xff],
        ),
        ("a member's payload size is negative", negative),
    ];
    let mut entries = Vec::new();
    for (_, start) in &bodies {
        let data = [start.as_slice(), BODY_MARKER].concat();
        entries.push(Entry {
            data,
            ..with_batch_count(2)
        });
    }
    entries.push(plain("next"));
    let broker = FakeBroker::start(Script::default(), entries).await;
    let client = safe_client(&broker).await;
    let options = ConsumerOptions {
        limits: Some(receive_limits(Arc::new(NeverCalled))),
        ..Default::default()
    };
    let reader = client.reader().with_topic(TOPIC).with_options(options);
    let mut reader: RawReader = reader.into_reader().await.unwrap();

    for (what, _) in &bodies {
        let error = raw_item(&mut reader).await.expect_err(what);
        for text in [format!("{error}"), format!("{error:?}")] {
            for marker in marker_renderings() {
                assert!(!text.contains(&marker), "{what}: {text}");
            }
        }
    }
    assert_eq!(raw_item(&mut reader).await.unwrap(), b"next");

    let logs = LOGS.lock().unwrap().clone();
    assert!(
        logs.contains("we got an error")
            && logs.contains("Error decoding batched messages: MapRes"),
        "the client's line for a polled error was captured"
    );
    for marker in marker_renderings() {
        assert!(!logs.contains(&marker), "a body in the logs");
    }
}

/// prost can put a number it read from the input into its error, and the input is a command
/// or a message's metadata. No digit, so no such number.
#[test]
fn a_frame_whose_protobuf_does_not_decode_says_nothing_read_from_it() {
    use bytes::BytesMut;
    use tokio_util::codec::Decoder;
    // A key far above any field number: prost's "invalid key value: N".
    let command = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f];
    let mut frame = ((command.len() + 4) as u32).to_be_bytes().to_vec();
    frame.extend_from_slice(&(command.len() as u32).to_be_bytes());
    frame.extend_from_slice(&command);
    let mut codec = pulsar::message::LimitedCodec {
        max_frame_bytes: FRAME_CAP,
    };
    let error = codec.decode(&mut BytesMut::from(&frame[..])).unwrap_err();
    for text in [format!("{error}"), format!("{error:?}")] {
        assert!(!text.chars().any(|c| c.is_ascii_digit()), "{text}");
    }
}

/// Where a decoder panics, the entry is skipped with that said, and the engine lives on.
#[tokio::test]
async fn a_decoder_that_panics_skips_its_entry_and_reading_continues() {
    #[derive(Debug)]
    struct Panics;
    impl PayloadDecoder for Panics {
        fn decode(
            &self,
            _: CompressionType,
            _: Option<u32>,
            _: &[u8],
            _: usize,
        ) -> Result<Vec<u8>, EntryRefusal> {
            panic!("a decoder bug");
        }
    }
    let entries = vec![
        compressed(CompressionType::Zlib, None, zlib(b"x")),
        plain("next"),
    ];
    let broker = FakeBroker::start(Script::default(), entries).await;
    let client = safe_client(&broker).await;
    let mut reader: RawReader = client
        .reader()
        .with_topic(TOPIC)
        .with_options(ConsumerOptions {
            limits: Some(receive_limits(Arc::new(Panics))),
            ..Default::default()
        })
        .into_reader()
        .await
        .unwrap();
    let first = reader.next().await.unwrap();
    assert!(
        matches!(
            first,
            Err(pulsar::Error::Consumer(ConsumerError::EntryRefused(
                EntryRefusal::DecoderFailed
            )))
        ),
        "{first:?}"
    );
    assert_eq!(reader.next().await.unwrap().unwrap().payload.data, b"next");
}

/// The guard every client is built with: a token never goes to an address without TLS,
/// whatever a lookup handed over; without a token, or over TLS, it lets the connection be.
#[test]
fn the_guard_keeps_a_token_off_any_plaintext_address() {
    use pulsar::{ConnectTarget, ConnectionGuard};
    let addresses = ["127.0.0.1:6650".parse().unwrap()];
    let check = |url: &str, authenticated: bool| {
        let url = url::Url::parse(url).unwrap();
        binary::PenguinGuard
            .check(&ConnectTarget {
                url: &url,
                proxy_to_broker_url: None,
                addresses: &addresses,
                authenticated,
            })
            .is_ok()
    };
    assert!(
        !check("pulsar://127.0.0.1:6650", true),
        "not even to this machine"
    );
    assert!(!check("pulsar://broker.example:6650", true));
    assert!(check("pulsar+ssl://broker.example:6651", true));
    assert!(check("pulsar://127.0.0.1:6650", false));
}

mod properties {
    use super::*;
    use bytes::BytesMut;
    use proptest::prelude::*;
    use proptest::test_runner::{Config, RngSeed};
    use tokio_util::codec::Decoder;

    /// Committed seeds: a failure here reproduces on every machine.
    fn config(seed: u64) -> Config {
        Config {
            cases: 48,
            rng_seed: RngSeed::Fixed(seed),
            failure_persistence: None,
            ..Config::default()
        }
    }

    proptest! {
        #![proptest_config(config(0x5EED_2026_1105))]

        /// Whatever the broker writes, the codec either waits, decodes a frame within the cap,
        /// or refuses, and a declared length over the cap is refused on its four bytes alone.
        #[test]
        fn the_frame_codec_never_takes_a_frame_above_the_cap(
            declared in any::<u32>(),
            rest in proptest::collection::vec(any::<u8>(), 0..256),
            cap in 8u64..512,
        ) {
            let mut codec = pulsar::message::LimitedCodec { max_frame_bytes: cap };
            let mut bytes = BytesMut::from(&declared.to_be_bytes()[..]);
            bytes.extend_from_slice(&rest);
            match codec.decode(&mut bytes) {
                Err(ConnectionError::FrameTooLarge { limit }) => {
                    prop_assert_eq!(limit, cap);
                    prop_assert!(u64::from(declared) > cap);
                }
                Ok(Some(_)) | Err(_) | Ok(None) => prop_assert!(u64::from(declared) <= cap),
            }
        }
    }

    fn members() -> impl Strategy<Value = Vec<String>> {
        proptest::collection::vec("[a-z]{0,12}", 0..8)
    }

    proptest! {
        #![proptest_config(config(0x5EED_2026_1106))]

        /// Any count against any layout, cut anywhere: at most the members there are and never
        /// more than the count, the permits stay within the credit, and the message after it
        /// is read.
        #[test]
        fn any_batch_count_and_layout_is_bounded_and_reading_continues(
            count in -3i32..12,
            members in members(),
            cut in any::<proptest::sample::Index>(),
        ) {
            let texts: Vec<&str> = members.iter().map(String::as_str).collect();
            let whole = batch(&texts).data;
            let intact = cut.index(whole.len() + 1) == whole.len();
            let data = whole[..cut.index(whole.len() + 1)].to_vec();
            let entry = Entry { data, ..with_batch_count(count) };
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let (received, peak) = runtime.block_on(async {
                let broker = FakeBroker::start(Script::default(), vec![entry, plain("after")]).await;
                let mut reader = open(&broker, &limits()).await;
                let mut received = Vec::new();
                loop {
                    match next(&mut reader).await {
                        ReaderEvent::Message(message) if message.bytes == b"after" => break,
                        ReaderEvent::Message(message) => received.push(message.bytes),
                        ReaderEvent::Skipped { .. } => {}
                        other => panic!("{other:?}"),
                    }
                }
                (received, broker.peak_permits.load(Ordering::SeqCst))
            });
            prop_assert!(peak <= 4);
            prop_assert!(received.len() <= members.len().max(1));
            prop_assert!(received.len() <= count.max(1) as usize);
            if intact && count > 1 && count as usize == members.len() {
                let expected: Vec<Vec<u8>> = members.iter().map(|m| m.as_bytes().to_vec()).collect();
                prop_assert_eq!(received, expected);
            }
        }
    }
}
