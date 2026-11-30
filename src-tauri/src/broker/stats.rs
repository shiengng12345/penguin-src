//! Parses the subset of Pulsar's topic `stats` payload the UI uses.
//!
//! Pulsar's stats payload carries dozens of fields the UI never reads, and
//! the set of fields changes between broker versions. This module maps only
//! the subset the UI actually uses and must tolerate everything else — an
//! unknown field arriving in a future Pulsar release must never fail the
//! parse (see `an_unknown_field_does_not_break_the_parse` below).
//!
//! Read-only: this module never touches the cache, the store, or the
//! database. It only turns a `serde_json::Value` into typed structs.
//!
//! ## Option<T> vs. a defaulted value
//!
//! Every mapped field below was assigned deliberately to one of two
//! treatments, never uniformly `#[serde(default)]` for convenience:
//!
//! - **Counts that answer "is the queue stuck" (backlog sizes, unacked
//!   counts, in-counters)** are `Option<T>`. A field silently defaulting to
//!   0 here would tell an operator the queue is drained or idle when we
//!   simply could not read the number — worse than an error, because 0
//!   looks like an answer.
//! - **Identity/diagnostic strings (consumer name, address, client
//!   version)** are `Option<String>`. An empty string is a plausible real
//!   value for some of these upstream, so defaulting a missing field to `""`
//!   would be indistinguishable from a real empty value.
//! - **`sub_type`** (subscription type) is [`SubscriptionType`], not
//!   `Option<String>` — it carries an in-band sentinel on top of ordinary
//!   absence, the same shape of problem as `oldest_backlog_message_age` and
//!   the consumer timestamps below; see "Sentinel values" below and
//!   `SubscriptionType`'s own doc.
//! - **`last_acked_timestamp` / `last_consumed_timestamp`** (consumer-level)
//!   are [`ConsumerTimestamp`], not `Option<i64>`. Epoch 0 is a real, very
//!   different instant (1970) from "never acked/consumed" — and (fix round
//!   1, task 11) "never acked/consumed" is itself a determinate fact,
//!   distinct from the field having been withheld. A bare `Option<i64>`
//!   cannot hold all three; see "Sentinel values" below and
//!   `ConsumerTimestamp`'s own doc.
//! - **`blocked_on_unacked_msgs`** is `Option<bool>` specifically, per the
//!   brief: this is the single most diagnostic consumer field (the broker
//!   itself stopped delivering) and must never be inferred. Defaulting
//!   absence to `false` would say "not blocked" for a consumer we simply
//!   have no data on.
//! - **Rates and throughput (`msgRateIn/Out`, `msgThroughputIn/Out`,
//!   subscription/consumer `msgRateOut`)** are `Option<f64>`. `msgRateOut`
//!   is the delivery signal Task 7's anomaly derivation reads to decide
//!   whether a subscription with a backlog has anyone actually consuming —
//!   it is the number an operator looks at first, not a supplementary one.
//!   A genuinely quiet topic legitimately reports `Some(0.0)`; a field a
//!   future Pulsar release renames must report `None` instead, because
//!   collapsing the two into a bare `0.0` would make "we lost the field"
//!   indistinguishable from "delivery has stopped" during triage — sending
//!   someone chasing an outage that does not exist.
//! - **`subscriptions`** uses `#[serde(default)]` to an empty collection
//!   when the key itself is absent — a topic legitimately has zero
//!   subscriptions, and that is a fact, not an unknown.
//! - **`consumers`** (fix round 2) is `Option<Vec<ConsumerStats>>`, not a
//!   bare `Vec` defaulted to empty. An *explicit* empty array is Pulsar
//!   telling us nobody is attached — a fact `derive_anomalies` acts on (see
//!   `a_subscription_with_no_consumers_parses_with_an_empty_list`). The key
//!   being *absent* is a different fact entirely: we do not know who, if
//!   anyone, is attached. An earlier version of this module used
//!   `#[serde(default)]` here too, collapsing both into the same empty
//!   `Vec` — which meant a payload that simply omitted `consumers` read as
//!   "confirmed nobody attached" and could raise
//!   `AnomalyKind::BacklogWithNoConsumer` from data that was never actually
//!   present. That was the last remaining path where an unknown could
//!   become a confident claim; see `broker::anomaly`'s module doc for how
//!   it now handles `None` here.
//!
//! Fields the wire payload carries that this module does not map (dozens —
//! see the real fixture) are silently ignored: there is no
//! `#[serde(deny_unknown_fields)]` anywhere in this module, deliberately.
//!
//! The three sentinel-carrying enums this module's fields rely on
//! (`BacklogAge`, `ConsumerTimestamp`, `SubscriptionType`) and the
//! normaliser functions that populate them from Pulsar's in-band magic
//! values live in `broker::stats_sentinels` (split out to keep both files
//! under this project's line cap) and are re-exported below, so every
//! existing `crate::broker::stats::{BacklogAge, ...}` path keeps working
//! unchanged. See that module's doc for the "Sentinel values" rationale.

use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use crate::broker::observe::ObserveCoverage;
use crate::broker::ports::PartitionedStatsMode;
use crate::broker::stats_sentinels::{normalize_consumer_timestamp, normalize_subscription_type};
pub use crate::broker::stats_sentinels::{BacklogAge, ConsumerTimestamp, SubscriptionType};
use crate::broker::stats_wire::RawTopicStats;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Local response budget for the optional per-partition stats request. The
/// HTTP body has its own 16 MiB registry limit; this count prevents a valid
/// but unexpectedly wide synthetic or Broker response from being normalized
/// into an unbounded map. It is a local safety budget, not a claim about the
/// maximum supported Pulsar cluster size.
pub const PARTITIONED_STATS_MAX_PARTITIONS: usize = 256;

/// B1 uses one registered `partitioned-stats` request at a time. Keeping the
/// concurrency budget explicit makes it impossible for a later caller to
/// silently fan this endpoint out into an unbounded request storm.
pub const PARTITIONED_STATS_MAX_CONCURRENCY: usize = 1;

/// What this call actually asked the broker for, alongside the stats it
/// returned (Task 1, controller ruling R34).
///
/// The product spec's §14.1 sketch asked for a generic `Metric<T>` with a
/// seven-state `quality` tag on every field. That is rejected: of the seven
/// states, only `notRequested` genuinely varies field-by-field within one
/// response (`forbidden` is response-level — a 403 the envelope already
/// carries; `unsupported` needs a per-broker-version capability matrix that
/// does not exist until Stage B). And the existing three-state enums
/// (`BacklogAge`, `ConsumerTimestamp`, `SubscriptionType`) already carry
/// *more* information than a generic `quality` tag would — collapsing
/// `BacklogAge::NoBacklog` (a determinate, healthy fact) into a bare
/// `quality: "unknown"` would destroy exactly the distinction those types
/// exist to preserve. This struct adds only the one axis those enums cannot
/// express on their own: whether the underlying REST call even asked.
///
/// Mirrors `StatsRequestScope` in
/// `packages/broker-contracts/src/topic-detail.ts` field-for-field; the wire
/// shape (a plain object, not an internally-tagged enum like `BacklogAge` —
/// there is no sentinel here, every field is a plain bool) is pinned by
/// `stats_request_scope_serialises_to_the_pinned_wire_shape` in
/// `stats_tests.rs`. Which `TopicStats`/`SubscriptionStats` fields each flag
/// governs is deliberately not duplicated here as a list of strings for the
/// UI to match against (ruling R38): that
/// is the exact defect the Overview panel was fixed for (a free-text list a
/// panel can only display, never reason about).
///
/// (Fix round 1, item 1) `precise_backlog` is **not** in the R38 "not
/// requested" mapping, on purpose: measured directly against the live
/// broker, `?getPreciseBacklog=false` and `?getPreciseBacklog=true` both
/// return `backlogSize` — the flag governs the number's *precision*, not
/// its presence. Rendering "Not requested" for a field the broker actually
/// answered would be the inverse of the lie this whole task exists to stop
/// (hiding a real number rather than fabricating a missing one). The flag
/// still belongs in this struct — it is a true, useful record of what was
/// asked — just not in the field-presence mapping.
///
/// (Fix round 1, item 4) This struct records **what this call asked for,
/// never what the broker actually did.** A 200 response does not prove the
/// broker honoured every query parameter — an unfamiliar broker version may
/// silently ignore a parameter it does not recognise (spec §12.3's closing
/// caution) — so `StatsRequestScope` is a fact about the request this
/// process sent, not a measurement of the broker's behaviour. Nothing in
/// this codebase may present it as the latter.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsRequestScope {
    /// `getPreciseBacklog` query parameter. Governs whether `backlogSize`
    /// was computed precisely (walking ledger metadata) or as a fast
    /// estimate — Pulsar always returns *a* number either way (measured
    /// directly — see the struct doc's fix-round-1 note), so this flag
    /// affects the number's precision, not its presence. Deliberately
    /// excluded from the R38 "not requested" field mapping for that reason.
    pub precise_backlog: bool,
    /// `subscriptionBacklogSize` query parameter. Per spec §12.3, computing
    /// this precisely can take ledger locks and is unsafe to request
    /// unconditionally against a busy broker — this is the flag Task 1
    /// exists to pin to `false` explicitly, rather than silently inheriting
    /// whatever the REST default happens to be.
    pub subscription_backlog_size: bool,
    /// `getEarliestTimeInBacklog` query parameter.
    pub earliest_time_in_backlog: bool,
    /// `excludePublishers` query parameter. Spec §12.3's default policy is
    /// "true for a lightweight view, false when instance detail is needed" —
    /// this codebase needs instance detail, so it is requested `false`
    /// explicitly (never left to the REST default, per the same §12.3
    /// caution `subscription_backlog_size` follows). No mapped field
    /// currently reads Pulsar's `publishers` array — nothing to gate on this
    /// flag yet — but it is recorded here so that changes the day something
    /// does.
    pub exclude_publishers: bool,
    /// `excludeConsumers` query parameter. Same default policy as
    /// `exclude_publishers`, requested `false` for the same reason. Measured
    /// directly against the live broker (fix round 1, item 3):
    /// `?excludeConsumers=true` returns `consumers: []` — **byte-identical**
    /// to a subscription Pulsar has confirmed has nobody attached. An
    /// excluded list is not an empty list (spec §12.3: "被排除的列表不是「列表为空」").
    /// `broker::anomaly` reads this flag directly off `TopicStats` and
    /// treats an excluded consumer list exactly like a withheld one (`None`)
    /// — see that module's doc for why `BacklogWithNoConsumer` must never
    /// fire from data this call declined to receive.
    pub exclude_consumers: bool,
}

/// The fixed `/stats` request scope this codebase sends today (Task 1; fix
/// round 1 added the last two fields): `PulsarAdminRest::get_topic_stats`
/// builds its request URL from exactly these five values, and
/// `parse_topic_stats` stamps every `TopicStats` it produces with this same
/// constant. One source of truth, so the URL that was actually sent and the
/// scope the UI (and `broker::anomaly`) are told to trust can never drift
/// apart. `earliest_time_in_backlog` is `true` since Phase 1 (spec §6.1,
/// Phase 0 V4b: it supplies `earliestMsgPublishTimeInBacklog` for an opened
/// topic); the other four stay `false`. The REST defaults are not the same
/// as the CLI defaults, and this codebase needs full instance detail (not the
/// lightweight view `exclude_publishers`/`exclude_consumers: true` would
/// give), so every flag is asked explicitly rather than inheriting whatever
/// the broker's REST default happens to be (spec §12.3).
pub const TOPIC_STATS_REQUEST_SCOPE: StatsRequestScope = StatsRequestScope {
    precise_backlog: false,
    subscription_backlog_size: false,
    earliest_time_in_backlog: true,
    exclude_publishers: false,
    exclude_consumers: false,
};

/// The per-topic fallback scope (spec §6.1 "Age cost"): identical to the
/// shipped scope except that it does not ask for the backlog age.
pub const TOPIC_STATS_NO_AGE_SCOPE: StatsRequestScope = StatsRequestScope {
    earliest_time_in_backlog: false,
    ..TOPIC_STATS_REQUEST_SCOPE
};

pub fn stats_scope_for(scope: crate::broker::ports::AgeScope) -> StatsRequestScope {
    match scope {
        crate::broker::ports::AgeScope::Measured => TOPIC_STATS_REQUEST_SCOPE,
        crate::broker::ports::AgeScope::NotMeasured => TOPIC_STATS_NO_AGE_SCOPE,
    }
}

/// The parsed subset of a Pulsar topic's `stats` payload.
///
/// `Serialize` (Task 8) is additive: every other consumer of this type
/// (`anomaly.rs`, this module's own tests) only ever builds or matches on
/// it in-process. Task 8 is the first to put it on the wire —
/// `TopicDetailDto.stats` in `broker::commands::topic_detail` — so this is
/// where the derive was added, `rename_all = "camelCase"` to match the
/// mirror in `packages/broker-contracts/src/topic-detail.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicStats {
    pub msg_rate_in: Option<f64>,
    pub msg_rate_out: Option<f64>,
    pub msg_throughput_in: Option<f64>,
    pub msg_throughput_out: Option<f64>,
    pub average_msg_size: Option<f64>,
    /// `u64` counter that can legitimately exceed JS's 2^53 - 1 safe-integer
    /// ceiling on a long-lived topic — serialised as a decimal string, never
    /// a bare JSON number. See `broker::wire_u64`'s module doc.
    #[serde(serialize_with = "crate::broker::wire_u64::serialize")]
    pub storage_size: Option<u64>,
    /// See `storage_size`'s doc above; same treatment, same reason.
    #[serde(serialize_with = "crate::broker::wire_u64::serialize")]
    pub backlog_size: Option<u64>,
    /// See `storage_size`'s doc above. Of the three, this is the one most
    /// likely to actually cross the line in practice: a cumulative counter
    /// on a long-lived, high-traffic topic, not a point-in-time size.
    #[serde(serialize_with = "crate::broker::wire_u64::serialize")]
    pub msg_in_counter: Option<u64>,
    /// Broker-reported cumulative dispatched counter; preserve decimal
    /// digits across the Rust/JSON/TypeScript boundary for values above 2^53.
    #[serde(serialize_with = "crate::broker::wire_u64::serialize")]
    pub msg_out_counter: Option<u64>,
    pub owner_broker: Option<String>,
    pub oldest_backlog_message_age: BacklogAge,
    /// `None` means publisher detail was omitted or excluded; `Some(vec![])`
    /// is the Broker's explicit empty list. The parser never converts one to
    /// the other and never creates a Producer to fill the gap.
    pub publishers: Option<Vec<PublisherStats>>,
    pub subscriptions: Vec<SubscriptionStats>,
    /// What this call actually asked the broker for (Task 1, R34) — see
    /// [`StatsRequestScope`]'s own doc.
    pub stats_request_scope: StatsRequestScope,
}

/// The mapped, read-only subset of one `stats.publishers` entry. Fields that
/// differ across Broker versions stay optional or as JSON values; a missing
/// field is not a fabricated zero or empty string.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublisherStats {
    /// Broker versions differ on whether this is numeric or string-shaped;
    /// preserve the raw JSON value rather than coercing it or inventing 0.
    pub producer_id: Option<serde_json::Value>,
    pub producer_name: Option<String>,
    pub address: Option<String>,
    pub client_version: Option<String>,
    pub access_mode: Option<String>,
    pub msg_rate_in: Option<f64>,
    pub msg_throughput_in: Option<f64>,
    pub average_msg_size: Option<f64>,
    pub connected_since: Option<serde_json::Value>,
    pub metadata: Option<serde_json::Value>,
}

/// The response DTO for the registered partition metadata operation.
/// `partitions: None` means the field was not supplied; it is never changed to
/// zero because zero can be a real Broker answer for a non-partitioned topic.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicPartitionMetadata {
    pub partitions: Option<u32>,
    pub deleted: Option<bool>,
}

/// Normalized result of `partitioned-stats`. The query mode is carried into
/// the DTO so aggregate and per-partition reads cannot be confused later.
/// `per_partition: None` means the response omitted that section; an explicit
/// empty object becomes `Some(empty)`. The synthetic fixture shape is not a
/// verified target-Broker contract until the SRE whitelist is available.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartitionedTopicStats {
    pub mode: PartitionedStatsMode,
    pub partition_count: Option<u32>,
    pub returned_partition_count: Option<u32>,
    pub aggregate: Option<TopicStats>,
    pub per_partition: Option<BTreeMap<String, TopicStats>>,
    /// Present only when the response explicitly proves the covered and
    /// failed partition set. Missing evidence remains `None`.
    pub coverage: Option<ObserveCoverage>,
    /// Source, units, and sampling time carried by the response, if present.
    pub observation: Option<StatsObservation>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsObservation {
    pub source: String,
    pub units: BTreeMap<String, String>,
    pub observed_at: String,
}

/// The parsed subset of one entry in the `subscriptions` map of a topic's
/// `stats` payload. `name` is not a field of the wire object itself — it is
/// the map key the object was found under.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionStats {
    pub name: String,
    pub msg_backlog: Option<u64>,
    pub unacked_messages: Option<u64>,
    pub msg_rate_out: Option<f64>,
    pub sub_type: SubscriptionType,
    /// `None` when Pulsar omitted the `consumers` key entirely — we do not
    /// know who, if anyone, is attached. `Some(vec![])` is a different,
    /// determinate fact: Pulsar sent the key with zero entries, i.e.
    /// "confirmed nobody attached". See the module doc's "fix round 2" note.
    pub consumers: Option<Vec<ConsumerStats>>,
}

/// The parsed subset of one entry in a subscription's `consumers` array.
///
/// `Default` is derived — every `Option` field defaults to `None` and both
/// `ConsumerTimestamp` fields default to `ConsumerTimestamp::Unknown` (its
/// own derived default) — purely so `anomaly.rs`'s tests can build a
/// `ConsumerStats` with `..Default::default()` and set only the field under
/// test — production code always goes through `parse_topic_stats` and never
/// relies on this.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumerStats {
    pub consumer_name: Option<String>,
    pub address: Option<String>,
    pub client_version: Option<String>,
    pub available_permits: Option<i64>,
    pub unacked_messages: Option<u64>,
    pub last_acked_timestamp: ConsumerTimestamp,
    pub last_consumed_timestamp: ConsumerTimestamp,
    pub msg_rate_out: Option<f64>,
    pub blocked_on_unacked_msgs: Option<bool>,
}

/// Parses the subset of a Pulsar topic `stats` response this module maps.
///
/// A field that is missing entirely is not an error (see the field-by-field
/// `Option`-vs-default reasoning in the module doc above). A field that is
/// present but the wrong JSON type is a [`BrokerErrorCode::MalformedResponse`]
/// — silently coercing it to a default would report a fabricated number as
/// fact. The error message names the JSON path of the offending field (via
/// `serde_path_to_error`) rather than just the bare type-mismatch message,
/// because `subscriptions` is keyed by name and nests a `consumers` array —
/// without a path, nothing tells a diagnosing engineer where to look.
pub fn parse_topic_stats(raw: &serde_json::Value) -> Result<TopicStats, BrokerError> {
    parse_topic_stats_with_scope(raw, TOPIC_STATS_REQUEST_SCOPE)
}

/// [`parse_topic_stats`] for a read issued under `scope`: the result is
/// stamped with the scope that was actually requested.
pub fn parse_topic_stats_with_scope(
    raw: &serde_json::Value,
    scope: StatsRequestScope,
) -> Result<TopicStats, BrokerError> {
    let parsed: RawTopicStats = serde_path_to_error::deserialize(raw).map_err(|e| BrokerError {
        code: BrokerErrorCode::MalformedResponse,
        message: format!(
            "failed to parse topic stats at `{}`: {}",
            e.path(),
            e.inner()
        ),
        retryable: false,
    })?;

    // BTreeMap iterates in key order already, so this is sorted by
    // construction — but subsequent SubscriptionStats identity does not
    // depend on that being a BTreeMap implementation detail, so we still
    // sort explicitly below.
    let mut subscriptions: Vec<SubscriptionStats> = parsed
        .subscriptions
        .into_iter()
        .map(|(name, sub)| SubscriptionStats {
            name,
            msg_backlog: sub.msg_backlog,
            // A count below zero is the broker's accounting slip (it logs one and reports it anyway), not a count:
            // unknown, and never a reason to fail the whole read.
            unacked_messages: sub.unacked_messages.and_then(|n| u64::try_from(n).ok()),
            msg_rate_out: sub.msg_rate_out,
            sub_type: normalize_subscription_type(sub.sub_type),
            consumers: sub.consumers.map(|consumers| {
                consumers
                    .into_iter()
                    .map(|c| ConsumerStats {
                        consumer_name: c.consumer_name,
                        address: c.address,
                        client_version: c.client_version,
                        available_permits: c.available_permits,
                        unacked_messages: c.unacked_messages.and_then(|n| u64::try_from(n).ok()),
                        last_acked_timestamp: normalize_consumer_timestamp(c.last_acked_timestamp),
                        last_consumed_timestamp: normalize_consumer_timestamp(
                            c.last_consumed_timestamp,
                        ),
                        msg_rate_out: c.msg_rate_out,
                        blocked_on_unacked_msgs: c.blocked_on_unacked_msgs,
                    })
                    .collect()
            }),
        })
        .collect();
    subscriptions.sort_by(|a, b| a.name.cmp(&b.name));

    Ok(TopicStats {
        msg_rate_in: parsed.msg_rate_in,
        msg_rate_out: parsed.msg_rate_out,
        msg_throughput_in: parsed.msg_throughput_in,
        msg_throughput_out: parsed.msg_throughput_out,
        average_msg_size: parsed.average_msg_size,
        storage_size: parsed.storage_size,
        backlog_size: parsed.backlog_size,
        msg_in_counter: parsed.msg_in_counter,
        msg_out_counter: parsed.msg_out_counter,
        owner_broker: parsed.owner_broker,
        // Spec §6.1, Phase 0 V1/V4b: the topic-level field stayed -1 with a
        // real backlog. It is never trusted, whatever the request scope; the
        // backlog age of an opened topic is read per subscription.
        oldest_backlog_message_age: BacklogAge::Unknown,
        publishers: parsed.publishers.map(|publishers| {
            publishers
                .into_iter()
                .map(|publisher| PublisherStats {
                    producer_id: publisher.producer_id,
                    producer_name: publisher.producer_name,
                    address: publisher.address,
                    client_version: publisher.client_version,
                    access_mode: publisher.access_mode,
                    msg_rate_in: publisher.msg_rate_in,
                    msg_throughput_in: publisher.msg_throughput_in,
                    average_msg_size: publisher.average_msg_size,
                    connected_since: publisher.connected_since,
                    metadata: publisher.metadata,
                })
                .collect()
        }),
        subscriptions,
        stats_request_scope: scope,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawTopicPartitionMetadata {
    #[serde(default)]
    partitions: Option<u32>,
    #[serde(default)]
    deleted: Option<bool>,
}

/// Parses the local B1 partition-metadata contract without defaulting missing
/// fields. A wrong top-level shape is a malformed response, not an empty
/// metadata object.
pub fn parse_topic_partition_metadata(
    raw: &serde_json::Value,
) -> Result<TopicPartitionMetadata, BrokerError> {
    let parsed: RawTopicPartitionMetadata =
        serde_path_to_error::deserialize(raw).map_err(|error| BrokerError {
            code: BrokerErrorCode::MalformedResponse,
            message: format!(
                "failed to parse topic partition metadata at `{}`: {}",
                error.path(),
                error.inner()
            ),
            retryable: false,
        })?;
    Ok(TopicPartitionMetadata {
        partitions: parsed.partitions,
        deleted: parsed.deleted,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPartitionedTopicStats {
    #[serde(default)]
    metadata: Option<RawTopicPartitionMetadata>,
    #[serde(default)]
    aggregate: Option<serde_json::Value>,
    #[serde(default)]
    partitions: Option<BTreeMap<String, serde_json::Value>>,
    #[serde(default)]
    failed_partitions: Option<Vec<String>>,
    #[serde(default)]
    observation: Option<RawStatsObservation>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawStatsObservation {
    source: String,
    units: BTreeMap<String, String>,
    observed_at: String,
}

fn malformed_partition_coverage(message: impl Into<String>) -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::MalformedResponse,
        message: message.into(),
        retryable: false,
    }
}

fn explicit_partition_coverage(
    mode: PartitionedStatsMode,
    declared_count: Option<u32>,
    returned_count: Option<usize>,
    failed_partitions: Option<Vec<String>>,
    has_aggregate: bool,
) -> Result<Option<ObserveCoverage>, BrokerError> {
    // Real Pulsar sends no `failedPartitions`: it leaves a partition it could not read out of `partitions`. Fewer
    // returned than declared is then a partial answer whose failed set it never named, so coverage stays unknown.
    if mode == PartitionedStatsMode::PerPartition
        && failed_partitions.is_none()
        && declared_count
            .zip(returned_count)
            .is_some_and(|(total, covered)| covered < total as usize)
    {
        return Ok(None);
    }
    let failed = failed_partitions.unwrap_or_default();
    let mut seen = std::collections::HashSet::new();
    if failed
        .iter()
        .any(|name| name.is_empty() || !seen.insert(name.clone()))
    {
        return Err(malformed_partition_coverage(
            "failedPartitions must contain unique non-empty partition names",
        ));
    }

    match mode {
        // An aggregate response is one broker-reported logical observation;
        // it is never synthesized by summing physical partition samples.
        PartitionedStatsMode::Aggregate if has_aggregate && failed.is_empty() => {
            Ok(Some(ObserveCoverage {
                covered: 1,
                total: 1,
                failed,
            }))
        }
        PartitionedStatsMode::Aggregate if !has_aggregate && failed.is_empty() => Ok(None),
        PartitionedStatsMode::Aggregate => Err(malformed_partition_coverage(
            "aggregate coverage cannot name failed partitions without an aggregate observation",
        )),
        PartitionedStatsMode::PerPartition => {
            let Some(returned) = returned_count else {
                return if failed.is_empty() {
                    Ok(None)
                } else {
                    Err(malformed_partition_coverage(
                        "failedPartitions requires a returned partition set",
                    ))
                };
            };
            let total = declared_count
                .map(u64::from)
                .unwrap_or(returned as u64 + failed.len() as u64);
            let covered = returned as u64;
            if total < covered || total - covered != failed.len() as u64 {
                return Err(malformed_partition_coverage(format!(
                    "partition coverage mismatch: covered={covered}, total={total}, failed={}",
                    failed.len()
                )));
            }
            Ok(Some(ObserveCoverage {
                covered,
                total,
                failed,
            }))
        }
    }
}

/// Parses aggregate/per-partition stats and enforces the local partition
/// count budget before normalizing nested payloads. Missing `metadata`,
/// `aggregate`, or `partitions` stays unknown; explicit empty maps remain
/// known empty maps. No aggregate is inferred by summing partition values.
pub fn parse_partitioned_topic_stats(
    raw: &serde_json::Value,
    mode: PartitionedStatsMode,
) -> Result<PartitionedTopicStats, BrokerError> {
    let parsed: RawPartitionedTopicStats =
        serde_path_to_error::deserialize(raw).map_err(|error| BrokerError {
            code: BrokerErrorCode::MalformedResponse,
            message: format!(
                "failed to parse partitioned topic stats at `{}`: {}",
                error.path(),
                error.inner()
            ),
            retryable: false,
        })?;

    let declared_count = parsed
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.partitions);
    let returned_count = parsed
        .partitions
        .as_ref()
        .map(|partitions| partitions.len());
    if declared_count.is_some_and(|count| count as usize > PARTITIONED_STATS_MAX_PARTITIONS)
        || returned_count.is_some_and(|count| count > PARTITIONED_STATS_MAX_PARTITIONS)
    {
        return Err(BrokerError {
            code: BrokerErrorCode::ReadOnlyBlocked,
            message: format!(
                "partitioned stats exceed the local budget of {PARTITIONED_STATS_MAX_PARTITIONS} partitions"
            ),
            retryable: false,
        });
    }

    // Both modes' requests ask getEarliestTimeInBacklog=false (`AdminQueryProfile`).
    let scope = TOPIC_STATS_NO_AGE_SCOPE;
    let aggregate = parsed
        .aggregate
        .as_ref()
        .map(|value| parse_topic_stats_with_scope(value, scope))
        .transpose()?;
    let per_partition = parsed
        .partitions
        .map(|partitions| {
            partitions
                .into_iter()
                .map(|(name, value)| {
                    let stats = parse_topic_stats_with_scope(&value, scope).map_err(|error| {
                        BrokerError {
                            code: error.code,
                            message: format!("partitioned stats `{name}`: {}", error.message),
                            retryable: error.retryable,
                        }
                    })?;
                    Ok((name, stats))
                })
                .collect::<Result<BTreeMap<_, _>, BrokerError>>()
        })
        .transpose()?;

    let coverage = explicit_partition_coverage(
        mode,
        declared_count,
        returned_count,
        parsed.failed_partitions,
        aggregate.is_some(),
    )?;
    let observation = parsed.observation.map(|observation| StatsObservation {
        source: observation.source,
        units: observation.units,
        observed_at: observation.observed_at,
    });

    Ok(PartitionedTopicStats {
        mode,
        partition_count: declared_count,
        returned_partition_count: returned_count.map(|count| count as u32),
        aggregate,
        per_partition,
        coverage,
        observation,
    })
}

/// Converts two cumulative counter observations into a non-negative rate.
/// A decrease means the broker reset or changed the counter baseline; it is
/// not negative traffic and must not create a fabricated anomaly.
pub fn counter_rate(previous: Option<u64>, current: Option<u64>, elapsed_ms: u64) -> Option<f64> {
    let (Some(previous), Some(current)) = (previous, current) else {
        return None;
    };
    if elapsed_ms == 0 || current < previous {
        return None;
    }
    Some((current - previous) as f64 * 1_000.0 / elapsed_ms as f64)
}

#[cfg(test)]
#[path = "stats_tests.rs"]
mod tests;
