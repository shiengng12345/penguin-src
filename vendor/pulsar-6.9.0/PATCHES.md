# Penguin's patches to the vendored `pulsar` client

This directory is the crates.io `pulsar` **6.9.0** source with Penguin's patches. The
original license and copyright files remain in this directory. Every change from the
upstream crate is listed here; a `diff -r` against the cached crate shows nothing else.
`rustfmt.toml` turns formatting off so that diff stays readable.

Penguin builds the crate with `default-features = false, features = ["tokio-runtime"]`
(native TLS, no codecs). Patch code marked "Penguin patch" in a comment is Penguin's own.

Do not upgrade this dependency or remove a patch without rerunning:

- the send evidence: `tests/broker_phase_a_binary.rs`, `tests/broker_phase_a_e2e.rs`
  (response loss, timeout, in-flight restart, no duplicate), and the keyed send against a
  real broker (`broker::commands::send::keyed`, `--ignored`);
- the Reader evidence: `broker::live::reader::client_tests` (fake broker, run by default)
  and `broker::live::local_pulsar_tests` (real broker, `--ignored`);
- the send-path patch tests: `broker::adapters::pulsar::binary::vendor_patch_tests` and
  `broker::adapters::pulsar::binary::connection_path_tests` (fake brokers on loopback,
  run by default);
- Add Pulsar's check, which reuses the TLS name and the route rule below:
  `broker::commands::draft_check` (fake brokers on loopback, run by default).

## One send attempt: `src/producer.rs`

Penguin sends one user-confirmed message at a time. `send_message` is changed from the
upstream reconnect-and-resend loop to one data-plane send attempt. If the connection is
lost or a write fails, the caller gets the error and treats a message that may have been
accepted as an unknown outcome; the same payload is never sent again silently.

`send_non_blocking_with_partition` exposes the partition a partitioned producer chose.
Pulsar's receipt from a partition commonly says `-1`, so the partition cannot be read
from the receipt.

## The partition of a one-partition topic: `src/producer.rs`

Added 2026-11-29. A partitioned topic with exactly one partition gets a single producer on
`<topic>-partition-0` (`ProducerInner::Single`), and upstream's single branch of
`send_non_blocking_with_partition` returned no partition. The broker's receipt from that
partition says `-1` as well, so Penguin recorded no partition for such a send although the
message is in partition 0. Without it the send cannot be placed on the partition's cursors,
matched to a dead-letter copy (`ORIGIN_MESSAGE_ID` names the partition), or to a consumer's
log, which names partition 0.

The single branch now reports `TopicProducer::partition()`, the number parsed from its own
topic name, exactly as the partitioned branch does. A topic that is not partitioned has no
`-partition-` in its name and still reports none. Nothing else changes: the same one send
attempt, the same receipt.

Evidence: `broker::adapters::pulsar::binary::vendor_patch_tests::a_single_partition_topic_records_partition_zero`
(a fake broker on loopback declaring one partition and answering the send with partition -1;
it failed before this patch with `None`). Rows written before this patch keep a null partition;
the ledger marks rows written after it (`partition_recorded`), and the send's page says
「分区 未记录」 for an older one rather than guessing 0.

## A connection guard: `src/connection.rs`, `src/connection_manager.rs`, `src/client.rs`, `src/error.rs`, `src/lib.rs`

Upstream connects inside service discovery, so a caller sees a broker address only after
an authenticated connection to it exists, and never sees a lookup redirect.

- `ConnectionGuard` and `ConnectTarget`, exported from the crate root, and
  `PulsarBuilder::with_connection_guard`.
- `Connection::new` asks the guard after resolving and before any socket. That is the
  only place the client opens a connection, so the check covers the configured URL, lookup
  redirects, advertised brokers and every reconnect. The guard is given the addresses that
  will be dialled, and exactly those are dialled, so a name cannot resolve differently in
  between. TLS still verifies the URL's host.
- `ConnectionError::GuardRefused(GuardRefusal)` is never retried.

Penguin's guard (`binary::PenguinGuard`) refuses any connection that would carry a token
to an address without TLS, whatever a lookup handed over. Without a guard the client
behaves as upstream.

## The TLS name of an IPv6 host: `src/connection.rs`, `src/lib.rs`

Upstream took the TLS name from `url.host().to_string()`, which keeps an IPv6 host's
brackets, and the TLS stack refuses that, so `pulsar+ssl://[2606:4700::1111]:6651` could
never connect. `tls_server_name` builds the name from the typed address; it is exported
for tests and for `binary::tls_preflight` in src-tauri, which dials and names the host with
it, so the handshake Add Pulsar's check and the error refinement make is the client's own.

## A broker reached through the service address: `src/connection.rs`, `src/connection_manager.rs`, `src/client.rs`, `src/lib.rs`

A cloud Pulsar (StreamNative's, for one) answers a lookup with a broker's own name, such as
`pb1-<cluster>:6651`. Inside the cloud's network that name reaches the broker. From outside,
through a VPN that publishes only the service address, it resolves to a private address
whose path cuts the TLS handshake before any certificate, or takes the socket and never
answers, so every send and Reader failed while the service address itself connected. The
entry on the service address routes by the TLS name (SNI); Pulsar's own clients call this the
SNI proxy protocol and need it set by hand.

- `Connection::new` dials the broker directly first, as upstream. The service address is
  dialled too, with the broker's name as the TLS name, when the direct attempt fails before
  any broker answered (`unreachable_before_broker`: the name did not resolve, the address
  refused or timed out, the handshake was cut, the connection dropped), or has not connected
  within the head start: `SNI_ROUTE_HEAD_START` (2 s), at most a quarter of the connection
  timeout, which is Penguin's whole budget for an operation. Then both run and the first
  connection made is kept; the other attempt is dropped and its socket closed. Without the
  head start a path that never answers holds the route back for every resolved address
  times the connection timeout, longer than any caller waits.
- While the route is remembered for the next broker, reconnects included (`SniRoute::at_once`),
  the direct attempt keeps only `SNI_ROUTE_REMEMBERED_HEAD_START` (250 ms, at most a quarter of
  the timeout) before the route is dialled beside it: a live view opens its partitions broker
  after broker under one deadline, and should pay the full head start once. A direct path that
  works still wins within the 250 ms, and a broker reached directly ends the memory; a stale
  memory costs at most 250 ms and one routed handshake. A client remembers whether its own last
  broker that could take the route was reached through it (`Connection::via_route`).
  `PulsarBuilder::with_route_memory` gives it a `RouteMemory` (exported from the crate root)
  instead: asked for each broker (`needed`) and told how each connection to a broker the route
  could take was made (`record`). Clients given the same one share it.
- `sni_route_candidate` decides where the route may go: a `pulsar+ssl` broker a lookup named,
  not the service address itself, not one reached through a proxy, and only through a
  `pulsar+ssl` service address. It and `unreachable_before_broker` are exported for tests;
  it is also used by Add Pulsar's check (below).
- Both attempts name and verify the broker's host; only the address dialled differs. The
  guard is asked for each, with the addresses that attempt dials. Every TLS failure of the
  direct attempt counts as unreachable, a refused certificate too: the route then trusts
  only a certificate valid for the broker's name, as the direct attempt would have.
- When neither connects: a broker's answer (a refused credential, a server error) outranks a
  failure to reach one, and the direct attempt's error outranks the route's, so without a
  broker's answer through the route the error is the direct attempt's, as before. A broker's
  answer through the route is returned at once, without waiting for a direct attempt still
  on its way.
- `ConnectionManager` gives its service URL as the route on every connection.

Penguin builds a new client for every send, so a memory per client paid the head start on every
send. `binary::PathRoutes` is one memory per network path (the service address's
`scheme://host:port`, the host lowercased and a default port filled in, with the TLS
verification setting and CA file; never a credential), given to every client Penguin builds in
`binary::client_with`: sends, Readers, probes. Per broker it keeps the last answer; a broker
without one takes the latest of the path. A route is remembered for 10 minutes from when it was
first learned (a later route win does not renew it), for at most 64 brokers per path and 64
paths, and nothing is persisted.

Add Pulsar's check depends on this patch from outside the client: `binary::reach_topic_broker`
in src-tauri calls `sni_route_candidate` to tell whether the broker it reached could have
been reached through the route, and mirrors `SNI_ROUTE_HEAD_START` (2 s, at most a quarter of
the timeout; private here) as the bound of its own handshake that tells which way it went. A
change to either must update that function and its tests (`broker::commands::draft_check`).
Its client has no route memory: how it reached the broker is measured fresh.

Known limit: nothing checks which broker the route reached. Behind a service address that
does not route by SNI (a plain TCP load balancer over all brokers with one wildcard
certificate), a direct path slower than the head start can lose to a connection with some
other broker, which then refuses the topic (`ServiceNotReady`): the operation fails rather
than succeeding late. Once that happened, the route is remembered for the path's next broker,
so it could happen again until a broker is reached directly: Penguin drops the path's memory
when a producer or a Reader is refused with `ServiceNotReady` (`binary::forget_route_after`),
so a memory costs at most one such failure per route learned. Nothing is sent to the wrong
broker.

Tests: `vendor_patch_tests::only_an_unreached_tls_broker_is_tried_through_the_service_address`,
and against TLS fake brokers on loopback (an entry that records the name each connection asks
for and the credential of each CONNECT), in `connection_path_tests`: a broker out of reach, a
broker that answers directly, a path that never answers, the route remembered for the next
broker and still dialled beside the direct attempt, a broker reached directly ending that, a
refusal through the route (and one that does not wait for a silent direct path), a 2 s budget
that still leaves the route time, the guard and the token on the routed attempt, an entry that
does not route the name, and a route that fails before a slower direct attempt wins. Most run
without TLS verification (the shared test leaf is valid for longer than macOS accepts); two run
with it on, against a CA and leaf made at test time (`rcgen`, valid 30 days): the route trusts
a certificate for the broker's name and refuses one that is not, sending no token under it.
The memory per path, in the same file: a second send through a path that never answers pays
only the short head start, and so does a Reader after a send; a broker reached directly ends it
for every client; two service addresses never share one; the direct attempt is still dialled; a
client without verification never relaxes one with it; a client without the option keeps its
own; the key, the 10 minutes from first learning and the per-broker answer; `ServiceNotReady`
clearing it, end to end through a route that reached the wrong broker (and for a Reader in
`broker::live::reader::client_tests`); and a whole press's admin and binary time
(`a_press_reports_admin_and_binary_time`).

## The broker's refusal survives: `src/connection.rs`

Upstream's `Connection::new` turned every fatal connect error into one generic I/O error,
and a retryable error on a second address hid it entirely (`localhost` resolves to `::1`
and `127.0.0.1`, so a token refused on one came back as "connection refused" from the
other). A refused credential read as a network failure. The first fatal error is now
returned as it is, ahead of any retryable one, and a broker's answer ahead of any other
fatal error (an address that could not be dialled at all, such as `::1` with IPv6 off).

## Addresses a broker supplies: `src/service_discovery.rs`

A lookup answer is broker data. Upstream called `host_str().unwrap()` on it, so an answer
such as `file:///tmp/broker` parsed as a URL and then panicked. An address without a host,
or with a different scheme from the configured URL, is now `ServiceDiscoveryError::NotFound`.
The scheme check also stops a broker answering a TLS client with a plaintext address.

The other `unwrap`, `expect` and `panic` sites on the paths Penguin uses (discovery,
connection, producer, frame decoding) each follow their own check of the value, or are on
paths Penguin does not call (batching, custom routing, async-std); none takes broker data
unchecked.

## Limits on what a broker can make the client hold: `src/connection_manager.rs`, `src/client.rs`, `src/lib.rs`, `src/error.rs`, `src/service_discovery.rs`, `src/message.rs`, `src/connection.rs`

Running out of memory aborts the whole app. `PulsarBuilder::with_limits` takes
`ConnectionLimits`; its default is no limit, as upstream.

- **Partition count.** `lookup_partitioned_topic` built one name per partition from a
  broker-supplied number. Above `max_partitions` it is now
  `ServiceDiscoveryError::TooManyPartitions`, before any name is built.
- **Frame size.** The decoder buffered whatever length a frame declared, up to 4 GiB.
  `LimitedCodec` returns `ConnectionError::FrameTooLarge` as soon as the four length bytes
  arrive. Only the tokio runtimes use it.
- **Closing the socket.** When the receiving half ended, the writer kept the socket and
  whatever it was writing until the whole connection was dropped, and a write blocked on a
  broker that stopped reading held it even then. Every write now races a signal that fires
  when the receiving half ends; the write is dropped and the socket closes. A send pending
  at that moment resolves as disconnected, which Penguin reports as an unknown outcome.
- **Unmatched frames.** A frame whose request id nobody waits for was kept without bound.
  Above 64 the connection closes, after draining queued registrations first so a real reply
  is never counted.

Penguin's sending and probing clients cap frames at 8 MiB and partitions at 1024; a
Reader's client caps frames at 1 MiB and partitions at 16.

## Credentials in logs: `build.rs`, `src/message.rs`, `src/connection.rs`, `src/authentication/basic.rs`

Upstream's derived Debug printed tokens, and messages are logged at trace level.

- the `connection message` trace line is gone;
- `build.rs` generates no Debug for `CommandConnect`, `AuthData`, `CommandLookupTopic` and
  `CommandPartitionedTopicMetadata`; `src/message.rs` writes it by hand, showing only
  whether a credential is present;
- `Payload` Debug shows sizes, not the body or property values;
- `BasicAuthentication` Debug is redacted.

`auth-oauth2` is not patched and stays off: its Display can print a secret.

## Message content in errors: `src/message.rs`, `src/consumer/message.rs`

A body, key or property value must never reach a log line, and the client logs the errors
it meets.

- **Parse errors.** nom's error was formatted with Debug, which prints the input it stopped
  at: for a batch that did not parse, the bodies. `parse_failure` keeps only the kind of
  failure.
- **Protobuf errors.** prost's text can hold a number read from the input; it is now fixed
  text.
- **Keys.** `Message::key_bytes` put a byte of the key into its error; it no longer does.

## Readers: `src/reader.rs`, `src/consumer/{limits,engine,topic,builder,options,data,mod}.rs`, `src/retry_op.rs`, `src/connection.rs`, `src/connection_manager.rs`, `src/client.rs`, `src/service_discovery.rs`, `src/error.rs`, `src/message.rs`, `PulsarApi.proto`

The live view and search are the only callers. A Reader's caps are its
`ConsumerOptions::limits` (`ReceiveLimits`), which only a Reader sets. `into_reader`
refuses, with `ConsumerError::ReaderRefused` and before asking the broker anything, a
Reader with no limits, one whose numbers do not hold (a credit and a queue of at least
one, and an ingress that holds a full credit of the largest frame), or one whose client may
create topics. A `Consumer` keeps upstream behaviour except where "every engine" or "every
connection" is said below.

- **No ack.** Upstream's Reader acknowledged every message as it was polled, which on a
  batch acknowledges the whole entry. It is now a pass-through; permits come from the
  engine as it takes messages.
- **The broker's permits, held to.** `IngressGauge` counts what the connection has handed
  over and the engine has not taken: the credit plus 16 frames that use no permit, and a
  byte cap. Going over closes the connection with `ConnectionError::IngressOverrun`.
- **The queue.** The channel to the caller is sized to `max_queue_messages` and its bytes
  are capped; the engine waits for room and grants no permit meanwhile.
- **Credit.** The batch size is the flow credit. Every engine: a batch count below one
  counts as one, and the permits sent are converted, not cast.
- **Batches.** The count is checked before anything is sized by it: above the cap or below
  one, the entry is `ConsumerError::EntryRefused` and the next is read. A count of one is a
  batch only if the body is exactly one member frame. Every engine: members are iterated,
  not collected.
- **Decompression.** Through `ReceiveLimits::decoder`, a `PayloadDecoder` the caller gives,
  under `max_decompressed_bytes`; this client's own codecs are off in Penguin's build and
  would read without a limit. Penguin's decoder (`decompress::CappedDecoder`) reads all four
  codecs, raw and framed Snappy, and Java's sync-flushed zlib. A compressed entry is decoded
  on a blocking thread; a decoder that panics is `EntryRefusal::DecoderFailed` and the next
  entry is read. Encrypted entries and chunks are not decoded.
- **A lost connection.** `ReconnectPolicy` bounds the retries, with a doubling backoff, and
  reports each as `ConsumerError::Reconnected`; a final error is `ConsumerError::Terminated`,
  the stream's last item. Penguin sets `max_attempts` to 0: a lost connection ends the
  Reader with `Terminated`, and the live view opens a new one under its own policy (search
  ends that partition), so there is one retry, Penguin's.
- **Why a connection closed, every connection.** `SharedError` keeps the first reason, never
  clears it, and hands every caller a copy. Upstream gave the reason to the first engine
  that asked and marked the connection valid again, so other partitions on the same socket
  retried a frame above the cap. The writer sets `Disconnected` when it stops for any
  cause. The send path never read this and is unchanged.
- **No topic created.** `PulsarBuilder::never_create_topics` makes a client that cannot make
  a topic exist; `into_reader` refuses any other. It sends
  `metadata_auto_creation_enabled: false` on every partition lookup and
  `force_topic_creation: false` on every subscribe. `PulsarApi.proto` gains the three
  upstream fields this needs (that one, `CommandConnected.feature_flags`, and
  `FeatureFlags.supports_get_partitioned_metadata_without_auto_creation`). A broker that
  does not advertise the flag is not asked at all:
  `ConnectionError::CannotPreventTopicCreation`.

Measured against a local Pulsar 4.2.4 with Penguin's live view: no subscription is left
after any ending, a business subscription's cursor is byte-identical before and after, and
an unload during a live session is reported as a `RECONNECTED` gap
(`broker::live::local_pulsar_tests`).

## Not taken from upstream's package

`Cargo.toml` keeps upstream's `[[example]]` and `[dev-dependencies]` sections and the
`examples/`, `.github/` files; they do not build into Penguin.
