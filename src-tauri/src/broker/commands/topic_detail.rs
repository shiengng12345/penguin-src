//! Topic detail and namespace overview — `broker_get_topic_detail` and
//! `broker_get_overview` (Phase A Task 8). This is where the parsing (Tasks
//! 5-6), the cursor positions, and the anomaly derivation (Task 7) finally
//! reach the IPC boundary the React app calls.
//!
//! ## `broker_list_subscriptions` is deliberately not built
//!
//! The design doc sketched a fifth command for this task,
//! `broker_list_subscriptions`. It is not built: Pulsar's `stats` payload
//! already carries the full subscription list with its consumers, so a
//! separate command would issue a second, identical HTTP request and hand
//! back a subset of what the caller just received in
//! `TopicDetailDto.stats.subscriptions`. If a later phase needs
//! subscriptions without the rest of the stats, add it then, with a reason.
//!
//! ## `broker_get_topic_detail` never touches the cache (ruling D-A2)
//!
//! Stats, subscriptions, consumers and cursor positions are the live
//! numbers read during triage — a cached backlog figure is not slightly
//! stale, it is actively misleading. This function has no `Connection`
//! parameter at all and never calls anything in `crate::broker::cache` or
//! `crate::broker::store`'s snapshot table; the only SQLite touch in
//! `broker_get_topic_detail` is `load_row`'s connection-metadata lookup
//! (name/URL/token), which is not stats. See
//! `tests/broker_topic_detail.rs`'s
//! `topic_detail_never_writes_a_cache_row` for the proof.
//!
//! ## `broker_get_overview`'s sampling cap
//!
//! Admin REST's topic-list endpoints ignore pagination and always return
//! every topic in the namespace (see `broker::topic_folding`'s module
//! doc) — a namespace with 10k topics would otherwise mean 10k live
//! `get_topic_stats` calls from one command invocation. `broker_get_overview`
//! samples at most [`MAX_OVERVIEW_TOPICS_SAMPLED`] topics (reusing the
//! cached topic *list*, per the phase's global constraint — only the list,
//! never the stats), and sets `truncated: true` plus a warning naming the
//! cap when there were more logical topics than that.
//!
//! ## `CapabilityProbeFailed` is produced here, not by `derive_anomalies`
//!
//! `anomaly::derive_anomalies` is pure and only ever sees a `TopicStats` —
//! it never holds a connection, so it can never probe anything. This
//! command holds the connection (it just built an admin client), so it is
//! the one place that can measure "can I even ask this broker basic
//! questions" and report the answer. The probe is a single, read-only
//! `broker_version()` call — not the full `capability::discover`, which (on
//! a non-read-only connection) creates and deletes a real scratch topic to
//! measure `can_write`. This phase is entirely read-only and never reaches
//! for a `WritePermit`; reusing `discover` here would smuggle one in through
//! a command whose brief explicitly forbids it. A failed probe becomes one
//! `Anomaly` (not an `IndeterminateCheck` — `CapabilityProbeFailed` is a
//! member of the closed `AnomalyKind` set precisely so overview callers can
//! switch on one set regardless of which check produced it), scoped to the
//! whole `tenant/namespace` rather than one topic, because that is what it
//! is evidence about.
//!
//! A per-topic `get_topic_stats` failure, in contrast, is reported as a
//! warning naming the topic, not as an `Anomaly` or `IndeterminateCheck`:
//! neither of those two types has a slot for "the whole payload for this
//! topic was unavailable" (every existing variant of both is about one
//! specific field within a stats payload the module DID receive), and
//! `ResultEnvelope::warnings` already exists for exactly this shape of
//! problem. Sampling continues with the remaining topics rather than
//! aborting the whole report over one topic's failure.

use crate::broker::anomaly::{self, Anomaly, AnomalyKind, IndeterminateCheck};
use crate::broker::envelope::{BrokerError, BrokerErrorCode, BrokerSource, ResultEnvelope};
use crate::broker::inactive_policy::{read_policy_before_open, EffectiveInactivePolicy};
use crate::broker::internal_stats::{self, InternalStats};
use crate::broker::observe::{ObserveFreshness, ObserveStatus, ObserveValue};
use crate::broker::open_rule::confirm_required;
use crate::broker::ports::{AgeScope, BrokerAdmin, PartitionedStatsMode, TopicRef};
use crate::broker::runtime_settings::BrokerRuntimeSettings;
use crate::broker::stats::{self, TopicStats};
use crate::broker::stats_snapshot::{parse_namespace_snapshot, NamespaceSnapshot};
use crate::broker::store::ConnectionRow;
use crate::broker::topic_folding::{fold_topics, partition_suffix, PageQueryDto, TopicSummaryDto};
use crate::broker::topic_summary::{classify_row, TopicLoadState};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

use super::{load_row, resolve_secret};

/// `BacklogOlderThanThreshold` fires at or past one hour old. Matches the
/// value every threshold-boundary test in `anomaly_tests.rs` exercises
/// (`derive_anomalies(.., 3600)`), so a topic already known to sit exactly
/// at this project's understood "old backlog" line does not silently start
/// reporting a different one over the IPC boundary than it does in the
/// already-tested pure logic.
pub const OLDEST_BACKLOG_THRESHOLD_SECS: i64 = 3600;

/// The most logical topics `broker_get_overview` will sample stats for in
/// one call. Named and bounded specifically so a namespace with 10k topics
/// costs one topic-list call plus 100 stats calls, never 10k — see the
/// module doc.
pub const MAX_OVERVIEW_TOPICS_SAMPLED: usize = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NamespacePolicyScope {
    Namespace,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NamespacePolicyKind {
    Retention,
    MessageTtl,
    BacklogQuotaMap,
}

/// B1 preserves the Broker's schema payload verbatim because the target
/// Broker version/shape is not yet SRE-whitelisted. `reported_version` is
/// optional evidence from the payload; its absence is not version zero.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaObservationDto {
    /// Schema versions are broker-controlled `u64` values. Keep the IPC
    /// representation precision-safe for the same reason as topic counters.
    #[serde(serialize_with = "crate::broker::wire_u64::serialize")]
    pub requested_version: Option<u64>,
    #[serde(serialize_with = "crate::broker::wire_u64::serialize")]
    pub reported_version: Option<u64>,
    pub raw: Value,
}

/// Namespace policy responses remain explicitly scoped to the namespace.
/// The raw JSON is retained because the target Broker's exact policy shape is
/// synthetic-unverified in this phase; missing policy fields are not filled
/// with zeroes or empty maps.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NamespacePolicyDto {
    pub scope: NamespacePolicyScope,
    pub kind: NamespacePolicyKind,
    pub raw: Value,
    /// False when Pulsar answered empty: not set on the namespace, the broker default applies.
    pub set: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub zh: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub en: Option<&'static str>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicObserveRequestDto {
    #[serde(default)]
    pub non_persistent_topics: bool,
    #[serde(default)]
    pub non_persistent_capability_known: bool,
    #[serde(default)]
    pub partition_metadata: bool,
    #[serde(default)]
    pub partitioned_stats_mode: Option<PartitionedStatsMode>,
    #[serde(default)]
    pub schema_capability_known: bool,
    #[serde(default)]
    pub latest_schema: bool,
    /// Accept both the legacy numeric IPC form and the precision-safe decimal
    /// string form. The TS contract emits the string form; accepting a number
    /// keeps direct Rust callers and older clients backwards-compatible.
    #[serde(default, deserialize_with = "deserialize_optional_u64")]
    pub schema_version: Option<u64>,
    #[serde(default)]
    pub namespace_policies: bool,
}

fn deserialize_optional_u64<'de, D>(deserializer: D) -> Result<Option<u64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<Value>::deserialize(deserializer)?;
    match value {
        None => Ok(None),
        Some(Value::Number(number)) => number.as_u64().map(Some).ok_or_else(|| {
            serde::de::Error::custom("schemaVersion must be a non-negative integer")
        }),
        Some(Value::String(version)) => version
            .parse::<u64>()
            .map(Some)
            .map_err(|_| serde::de::Error::custom("schemaVersion must be a decimal u64 string")),
        Some(_) => Err(serde::de::Error::custom(
            "schemaVersion must be a decimal u64 string or integer",
        )),
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicObserveDto {
    pub non_persistent_topics: ObserveValue<Vec<String>>,
    pub partition_metadata: ObserveValue<stats::TopicPartitionMetadata>,
    pub partitioned_stats: ObserveValue<stats::PartitionedTopicStats>,
    pub latest_schema: ObserveValue<SchemaObservationDto>,
    pub schema_version: ObserveValue<SchemaObservationDto>,
    pub namespace_retention: ObserveValue<NamespacePolicyDto>,
    pub namespace_message_ttl: ObserveValue<NamespacePolicyDto>,
    pub namespace_backlog_quota_map: ObserveValue<NamespacePolicyDto>,
}

impl TopicObserveDto {
    pub fn not_requested() -> Self {
        Self {
            non_persistent_topics: ObserveValue::not_requested(
                "non-persistent topic list was not requested",
            ),
            partition_metadata: ObserveValue::not_requested("partition metadata was not requested"),
            partitioned_stats: ObserveValue::not_requested(
                "partitioned stats require an explicit aggregate or per-partition mode",
            ),
            latest_schema: ObserveValue::not_requested("latest schema was not requested"),
            schema_version: ObserveValue::not_requested("schema version was not requested"),
            namespace_retention: ObserveValue::not_requested(
                "namespace retention was not requested",
            ),
            namespace_message_ttl: ObserveValue::not_requested(
                "namespace message TTL was not requested",
            ),
            namespace_backlog_quota_map: ObserveValue::not_requested(
                "namespace backlog quota map was not requested",
            ),
        }
    }
}

/// Preserve the unverified schema response instead of projecting it into a
/// guessed default shape. A schema response must be an object for the local
/// DTO, but an absent `version` remains `None` and the original object is
/// still available in `raw`.
pub fn parse_schema_observation(
    raw: &Value,
    requested_version: Option<u64>,
) -> Result<SchemaObservationDto, BrokerError> {
    if !raw.is_object() {
        return Err(BrokerError {
            code: BrokerErrorCode::MalformedResponse,
            message: "schema response must be a JSON object".to_string(),
            retryable: false,
        });
    }
    Ok(SchemaObservationDto {
        requested_version,
        reported_version: raw.get("version").and_then(parse_optional_u64),
        raw: raw.clone(),
    })
}

fn parse_optional_u64(value: &Value) -> Option<u64> {
    match value {
        Value::Number(number) => number.as_u64(),
        Value::String(value) => value.parse::<u64>().ok(),
        _ => None,
    }
}

/// Policy fields are intentionally not guessed before the target Broker
/// shape is verified. This wrapper records the policy level/kind and retains
/// the exact JSON, including `{}` or `null` responses.
pub fn parse_namespace_policy(
    raw: &Value,
    kind: NamespacePolicyKind,
) -> Result<NamespacePolicyDto, BrokerError> {
    let set = !raw.is_null();
    Ok(NamespacePolicyDto {
        scope: NamespacePolicyScope::Namespace,
        kind,
        raw: raw.clone(),
        set,
        zh: (!set).then_some("命名空间没有单独设置，用的是 broker 的默认值"),
        en: (!set).then_some("Not set on the namespace: the broker's default applies"),
    })
}

fn observation_now() -> String {
    chrono::Utc::now().to_rfc3339()
}

pub(crate) fn known_observation<T>(value: T) -> ObserveValue<T> {
    ObserveValue::known(value, ObserveFreshness::Live, observation_now())
}

pub(crate) use crate::broker::observe::observe_error_value;

fn malformed_observation<T>(error: BrokerError) -> ObserveValue<T> {
    observe_error_value(&error, false)
}

/// Performs only the B1 reads explicitly selected by the request. Every
/// operation below calls the BrokerAdmin port; no command builds a path.
pub async fn build_topic_detail_with_observe(
    admin: &dyn BrokerAdmin,
    topic_ref: &TopicRef,
    request: &TopicObserveRequestDto,
) -> Result<TopicDetailDto, BrokerError> {
    let mut detail = build_topic_detail(admin, topic_ref, AgeScope::Measured).await?;
    detail.observe = build_topic_observations(admin, topic_ref, request).await;
    Ok(detail)
}

pub async fn build_topic_observations(
    admin: &dyn BrokerAdmin,
    topic_ref: &TopicRef,
    request: &TopicObserveRequestDto,
) -> TopicObserveDto {
    let mut result = TopicObserveDto::not_requested();

    if request.non_persistent_topics {
        result.non_persistent_topics = if request.non_persistent_capability_known {
            match admin
                .list_non_persistent_topics(&topic_ref.tenant, &topic_ref.namespace)
                .await
            {
                Ok(value) => known_observation(value),
                Err(error) => observe_error_value(&error, false),
            }
        } else {
            ObserveValue::unsupported(
                "non-persistent topic-list capability is not established; request not sent",
                None,
                None,
            )
        };
    }

    if request.partition_metadata {
        result.partition_metadata = if topic_ref.persistent {
            match admin.get_topic_partition_metadata(topic_ref).await {
                Ok(raw) => match stats::parse_topic_partition_metadata(&raw) {
                    Ok(value) => known_observation(value),
                    Err(error) => malformed_observation(error),
                },
                Err(error) => observe_error_value(&error, false),
            }
        } else {
            ObserveValue::unsupported(
                "partition metadata is only registered for persistent topics",
                None,
                None,
            )
        };
    }

    if let Some(mode) = request.partitioned_stats_mode {
        result.partitioned_stats = if topic_ref.persistent {
            match admin.get_topic_partitioned_stats(topic_ref, mode).await {
                Ok(raw) => match stats::parse_partitioned_topic_stats(&raw, mode) {
                    Ok(value) => known_observation(value),
                    Err(error) => malformed_observation(error),
                },
                Err(error) => observe_error_value(&error, false),
            }
        } else {
            ObserveValue::unsupported(
                "partitioned stats are only registered for persistent topics",
                None,
                None,
            )
        };
    }

    if request.latest_schema {
        result.latest_schema = if request.schema_capability_known {
            match admin.get_latest_schema(topic_ref).await {
                Ok(raw) => match parse_schema_observation(&raw, None) {
                    Ok(value) => known_observation(value),
                    Err(error) => malformed_observation(error),
                },
                Err(error) => observe_error_value(&error, false),
            }
        } else {
            ObserveValue::unsupported(
                "schema capability is not established; latest-schema request not sent",
                None,
                None,
            )
        };
    }

    if let Some(version) = request.schema_version {
        result.schema_version = if request.schema_capability_known {
            match admin.get_schema_version(topic_ref, version).await {
                Ok(raw) => match parse_schema_observation(&raw, Some(version)) {
                    Ok(value) => known_observation(value),
                    Err(error) => malformed_observation(error),
                },
                Err(error) => observe_error_value(&error, false),
            }
        } else {
            ObserveValue::unsupported(
                "schema capability is not established; schema-version request not sent",
                None,
                None,
            )
        };
    }

    if request.namespace_policies {
        result.namespace_retention = match admin
            .get_namespace_retention(&topic_ref.tenant, &topic_ref.namespace)
            .await
        {
            Ok(raw) => match parse_namespace_policy(&raw, NamespacePolicyKind::Retention) {
                Ok(value) => known_observation(value),
                Err(error) => malformed_observation(error),
            },
            Err(error) => observe_error_value(&error, false),
        };
        result.namespace_message_ttl = match admin
            .get_namespace_message_ttl(&topic_ref.tenant, &topic_ref.namespace)
            .await
        {
            Ok(raw) => match parse_namespace_policy(&raw, NamespacePolicyKind::MessageTtl) {
                Ok(value) => known_observation(value),
                Err(error) => malformed_observation(error),
            },
            Err(error) => observe_error_value(&error, false),
        };
        result.namespace_backlog_quota_map = match admin
            .get_namespace_backlog_quota_map(&topic_ref.tenant, &topic_ref.namespace)
            .await
        {
            Ok(raw) => match parse_namespace_policy(&raw, NamespacePolicyKind::BacklogQuotaMap) {
                Ok(value) => known_observation(value),
                Err(error) => malformed_observation(error),
            },
            Err(error) => observe_error_value(&error, false),
        };
    }

    result
}

/// What `broker_get_topic_detail` returns. Mirrors `TopicDetail` in
/// `packages/broker-contracts/src/topic-detail.ts`.
///
/// Carries `indeterminate` alongside `anomalies`, even though the Task 8
/// brief's sketch of this type listed only `{ topic, stats, internal,
/// anomalies }`. Dropping it would make this the one place in the whole
/// module that ignores the phase's own central rule ("nothing is presented
/// as measured unless it was measured... a check that could not run must
/// reach the caller as an `IndeterminateCheck`, never as silence") — and it
/// would make `derive_indeterminate_checks`, which the brief explicitly
/// lists as an interface this task consumes, a function this task calls
/// and then throws the result away. Keeping it is the reading consistent
/// with every other ruling in this brief and the anomaly module it draws
/// on.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicDetailDto {
    pub topic: String,
    pub stats: TopicStats,
    pub internal: InternalStats,
    pub anomalies: Vec<Anomaly>,
    pub indeterminate: Vec<IndeterminateCheck>,
    pub observe: TopicObserveDto,
}

/// What `broker_get_overview` returns. Mirrors `OverviewReport` in
/// `packages/broker-contracts/src/anomaly.ts` field-for-field (that
/// contract already existed, written alongside Task 7's TypeScript;
/// this is its Rust counterpart).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewReportDto {
    pub tenant: String,
    pub namespace: String,
    pub topics_sampled: usize,
    pub topics_total: usize,
    pub truncated: bool,
    pub anomalies: Vec<Anomaly>,
    pub indeterminate: Vec<IndeterminateCheck>,
    /// How many of the sampled topics were not read: their stats fetch
    /// failed (Phase A final review, finding 1), or `sample_overview` left
    /// them unread on purpose — a read could get an idle topic deleted, a
    /// partitioned topic whose partitions were deleted has only its metadata
    /// left, and a topic is never judged by the cached list's partitions when
    /// the live lists could not settle them. Each one already produces a
    /// free-text warning ("topic \"X\":
    /// stats unavailable (...)" or "topic \"X\": not read: <reason>") that a
    /// caller can only display, never reason about — this is the determinate
    /// field a caller (`AnomalyPanel`'s `FindingsSection`) can act on instead:
    /// suppress the "every check ran" claim whenever this is non-zero,
    /// rather than needing to parse warning text to know a sweep was
    /// incomplete. `0` is a real answer ("every sampled topic was read"),
    /// not an absence — never optional, mirroring `indeterminate` (R23).
    pub topics_unavailable: usize,
}

/// Fetches, parses, and derives anomalies for one topic's stats + internal
/// stats — the logic behind `broker_get_topic_detail`, factored out so
/// `tests/broker_topic_detail.rs` can exercise it directly against the live
/// broker without needing a SQLite-backed connection row, the same way
/// `tests/broker_topic_list.rs` calls `BrokerAdmin` methods directly instead
/// of the `#[tauri::command]` wrapper. Takes `&dyn BrokerAdmin`, not a
/// concrete adapter, per the brief: "Use the trait; do not build your own
/// request."
///
/// Never touches the cache — see the module doc's ruling D-A2 section.
///
/// `scope` decides whether the `/stats` read asks for the backlog age (spec
/// §6.1 "Age cost", Ruling B13): `Measured` only for a topic the user opened
/// (`broker_get_topic_detail*`); the legacy overview samples topics nobody
/// opened, so it passes `NotMeasured`.
pub async fn build_topic_detail(
    admin: &dyn BrokerAdmin,
    topic_ref: &TopicRef,
    scope: AgeScope,
) -> Result<TopicDetailDto, BrokerError> {
    let raw_stats = admin.get_topic_stats_scoped(topic_ref, scope).await?;
    let parsed_stats =
        stats::parse_topic_stats_with_scope(&raw_stats, stats::stats_scope_for(scope))?;

    let raw_internal = admin.get_topic_internal_stats(topic_ref).await?;
    let parsed_internal = internal_stats::parse_internal_stats(&raw_internal)?;

    let anomalies = anomaly::derive_anomalies(
        &topic_ref.topic,
        &parsed_stats,
        OLDEST_BACKLOG_THRESHOLD_SECS,
    );
    let indeterminate = anomaly::derive_indeterminate_checks(&topic_ref.topic, &parsed_stats);

    Ok(TopicDetailDto {
        topic: topic_ref.topic.clone(),
        stats: parsed_stats,
        internal: parsed_internal,
        anomalies,
        indeterminate,
        observe: TopicObserveDto::not_requested(),
    })
}

#[tauri::command]
pub async fn broker_get_topic_detail(
    connection_id: String,
    tenant: String,
    namespace: String,
    topic: String,
    persistent: bool,
) -> Result<ResultEnvelope<TopicDetailDto>, String> {
    let row = load_row(&connection_id)?;
    let token = resolve_secret(row.secret_handle_id.as_deref())?;
    let admin = super::admin_for_row(&row, token).map_err(|e| e.message)?;

    let topic_ref = TopicRef {
        tenant,
        namespace,
        topic,
        persistent,
    };
    let settings = super::stored_runtime_settings(&row);
    // No observation asked: the plain read is `build_topic_detail`'s, unchanged.
    let request = TopicObserveRequestDto::default();
    Ok(read_topic_detail(&admin, &topic_ref, settings.as_ref(), &request).await)
}

#[tauri::command]
pub async fn broker_get_topic_detail_observe(
    connection_id: String,
    tenant: String,
    namespace: String,
    topic: String,
    persistent: bool,
    request: TopicObserveRequestDto,
) -> Result<ResultEnvelope<TopicDetailDto>, String> {
    let row = load_row(&connection_id)?;
    let token = resolve_secret(row.secret_handle_id.as_deref())?;
    let admin = super::admin_for_row(&row, token).map_err(|e| e.message)?;

    let topic_ref = TopicRef {
        tenant,
        namespace,
        topic,
        persistent,
    };
    let settings = super::stored_runtime_settings(&row);
    Ok(read_topic_detail(&admin, &topic_ref, settings.as_ref(), &request).await)
}

/// The read behind both detail commands: the open rule, then a plain topic's
/// `/stats` and ledger, or a partitioned parent's stats per partition.
async fn read_topic_detail(
    admin: &dyn BrokerAdmin,
    topic_ref: &TopicRef,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
    request: &TopicObserveRequestDto,
) -> ResultEnvelope<TopicDetailDto> {
    let read = async {
        let partitioned = refuse_unsafe_read(admin, topic_ref, settings).await?;
        let detail = if partitioned {
            partitioned_topic_detail(admin, topic_ref, request).await?
        } else {
            build_topic_detail_with_observe(admin, topic_ref, request).await?
        };
        Ok::<_, BrokerError>((detail, partitioned))
    };
    match read.await {
        Ok((detail, partitioned)) => {
            let counts = detail
                .observe
                .partitioned_stats
                .value
                .as_ref()
                .map(|stats| (stats.returned_partition_count, stats.partition_count));
            let mut envelope = ResultEnvelope::ok(detail, BrokerSource::AdminRest);
            if partitioned {
                let name = super::full_topic_name(topic_ref);
                envelope.warnings.push(format!(
                    "topic \"{name}\" is partitioned: \"stats\" is its partitions' aggregate and \
                     \"observe.partitionedStats\" each partition's; its ledger detail \
                     (\"internal\") is not read"
                ));
                // Pulsar leaves a partition whose read failed out of `partitions` and out of the
                // aggregate alike (stats.rs), so the queue view's rule applies (queue.rs).
                let answered = match counts {
                    Some((Some(returned), Some(total))) if returned >= total => None,
                    Some((Some(returned), Some(total))) => {
                        Some(format!("only {returned} of {total} partitions answered"))
                    }
                    _ => Some("how many of its partitions answered is unknown".to_string()),
                };
                if let Some(answered) = answered {
                    envelope.warnings.push(format!(
                        "topic \"{name}\": {answered}: \"stats\" and its findings are lower bounds"
                    ));
                }
            }
            envelope
        }
        Err(err) => ResultEnvelope::failed(err, BrokerSource::AdminRest),
    }
}

/// A partitioned parent has no `/stats` of its own (Pulsar answers 404
/// "Topic not found"), so its detail reads `partitioned-stats` per partition,
/// as the Broker page's queue view does: `stats` is the response's top level
/// (the aggregate, without the backlog age) and `observe.partitionedStats`
/// each partition's, whatever mode the request named. No ledger is read, so
/// `internal` stays empty (`read_topic_detail` warns).
async fn partitioned_topic_detail(
    admin: &dyn BrokerAdmin,
    topic_ref: &TopicRef,
    request: &TopicObserveRequestDto,
) -> Result<TopicDetailDto, BrokerError> {
    let raw = admin
        .get_topic_partitioned_stats(topic_ref, PartitionedStatsMode::PerPartition)
        .await?;
    let stats =
        stats::parse_topic_stats_with_scope(&raw, stats::stats_scope_for(AgeScope::NotMeasured))?;
    let others = TopicObserveRequestDto {
        partitioned_stats_mode: None,
        ..request.clone()
    };
    let mut observe = build_topic_observations(admin, topic_ref, &others).await;
    observe.partitioned_stats =
        match stats::parse_partitioned_topic_stats(&raw, PartitionedStatsMode::PerPartition) {
            Ok(value) => known_observation(value),
            Err(error) => malformed_observation(error),
        };
    Ok(TopicDetailDto {
        topic: topic_ref.topic.clone(),
        anomalies: anomaly::derive_anomalies(
            &topic_ref.topic,
            &stats,
            OLDEST_BACKLOG_THRESHOLD_SECS,
        ),
        indeterminate: anomaly::derive_indeterminate_checks(&topic_ref.topic, &stats),
        stats,
        internal: InternalStats {
            entries_added_counter: None,
            number_of_entries: None,
            last_confirmed_entry: None,
            cursors: Vec::new(),
            ledgers: None,
        },
        observe,
    })
}

/// The open rule for `broker_get_topic_detail*`, whose reads load a topic no
/// session opened (the AI's `broker_topic_detail*` tools call them): like
/// `sample_overview`, they read it only when opening it would need no confirm,
/// judged from the non-loading reads `workspace::open_topic_with` sends (both
/// topic lists live). `Ok(partitioned)` when it may be read.
async fn refuse_unsafe_read(
    admin: &dyn BrokerAdmin,
    topic_ref: &TopicRef,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> Result<bool, BrokerError> {
    let (existence, partitions) = super::find_topic_with_partitions(admin, topic_ref).await?;
    let full_name = existence.full_name;
    if !existence.exists {
        return Err(BrokerError {
            code: BrokerErrorCode::NotFound,
            message: format!("topic \"{full_name}\": not in its namespace's topic lists"),
            retryable: false,
        });
    }
    // `partitioned_topic_detail`'s per-partition read is registered for persistent topics only.
    if existence.partitioned && !topic_ref.persistent {
        return Err(BrokerError {
            code: BrokerErrorCode::NotSupportedHere,
            message: format!(
                "topic \"{full_name}\" is partitioned and non-persistent: this detail reads each \
                 partition's stats, which Penguin does only for persistent topics. Open it with \
                 broker_open_topic, then read it with broker_topic_workspace (pass partitioned: true)."
            ),
            retryable: false,
        });
    }
    let (tenant, namespace) = (&topic_ref.tenant, &topic_ref.namespace);
    let (snapshot, policy) = tokio::join!(
        admin.get_broker_stats_topics(),
        read_policy_before_open(admin, tenant, namespace, settings)
    );
    let snapshot = snapshot.and_then(|raw| parse_namespace_snapshot(&raw, tenant, namespace));
    let physical = if existence.partitioned {
        partitions
    } else {
        vec![full_name.clone()]
    };
    match not_read_reason(
        &full_name,
        existence.partitioned,
        &physical,
        snapshot.as_ref(),
        &policy,
    ) {
        Some(message) => Err(BrokerError {
            code: BrokerErrorCode::ReadOnlyBlocked,
            message,
            retryable: false,
        }),
        None => Ok(existence.partitioned),
    }
}

/// Whether sampling stopped before covering every logical topic in the
/// namespace. Split out as its own pure function, unit-tested directly
/// below, because nothing in this test suite can spin up a live 10k-topic
/// broker to exercise the cap end-to-end — this is the decision the cap
/// actually rests on, proven without one.
fn overview_is_truncated(topics_total: usize, topics_sampled: usize) -> bool {
    topics_total > topics_sampled
}

/// Turns the outcome of the capability probe (a bare `broker_version()`
/// call — see the module doc) into `Some(Anomaly)` on failure, `None` on
/// success. Split out as a pure function of an already-resolved `Result`,
/// rather than inlining the match on the live `.await` call, specifically
/// so this decision — which is the entire reason `broker_get_overview`
/// exists to emit `CapabilityProbeFailed` at all — is unit-testable without
/// a live broker or a hand-rolled `BrokerAdmin` mock (see the tests below).
fn capability_probe_anomaly(scope: &str, probe: Result<String, BrokerError>) -> Option<Anomaly> {
    probe.err().map(|err| Anomaly {
        kind: AnomalyKind::CapabilityProbeFailed,
        topic: scope.to_string(),
        subscription: None,
        detail: format!(
            "Could not confirm this connection's basic capabilities: the broker version probe \
             failed ({}). Anomaly checks below may be based on a broker that is only partially \
             reachable.",
            err.message
        ),
        observed_value: err.message,
    })
}

#[tauri::command]
pub async fn broker_get_overview(
    connection_id: String,
) -> Result<ResultEnvelope<OverviewReportDto>, String> {
    let row = load_row(&connection_id)?;
    let token = resolve_secret(row.secret_handle_id.as_deref())?;
    let conn = crate::db::open_product_db_shared()?;
    build_overview(conn, &row, token).await
}

/// The logic behind `broker_get_overview`, factored out exactly like
/// `topic::list_topics_through_cache` — takes its `Connection` by value
/// (never a `&Connection` held across an `.await`; see that function's own
/// doc comment for why) so `tests/broker_topic_detail.rs` can exercise it
/// against a scratch SQLite file instead of the real product database, the
/// same way `tests/broker_cache.rs` and `tests/broker_topology.rs` do for
/// their own cache-backed commands.
pub async fn build_overview(
    conn: rusqlite::Connection,
    row: &ConnectionRow,
    token: Option<String>,
) -> Result<ResultEnvelope<OverviewReportDto>, String> {
    let tenant = row.default_tenant.clone();
    let namespace = row.default_namespace.clone();

    // The topic *list* is allowed to come from the cache (it is structural,
    // not a live number) — this is the one place `broker_get_overview` may
    // touch `broker::cache` at all. It only picks the topics to sample:
    // `sample_overview` reads their partitions from the lists live, and every
    // stats call made below this point is live; see the module doc.
    let query = PageQueryDto {
        offset: 0,
        limit: MAX_OVERVIEW_TOPICS_SAMPLED,
        search: None,
        sort_by: None,
        sort_dir: None,
    };
    let list_envelope = super::topic::list_topics_through_cache(
        conn,
        row,
        &tenant,
        &namespace,
        &query,
        false,
        token.clone(),
    )
    .await?;

    let Some(page) = list_envelope.data else {
        // Could not learn which topics exist at all (no cache, and the live
        // fetch failed) — there is nothing to sample, so the whole command
        // fails the same way `broker_list_topics` would for the identical
        // input.
        let error = list_envelope.error.unwrap_or_else(|| BrokerError {
            code: BrokerErrorCode::SourceUnavailable,
            message: "topic list unavailable for reasons the broker did not report".to_string(),
            retryable: true,
        });
        return Ok(ResultEnvelope::failed(error, list_envelope.source));
    };

    let topics_total = page.total;
    let topics_sampled = page.items.len();
    let truncated = overview_is_truncated(topics_total, topics_sampled);

    let mut warnings = list_envelope.warnings;
    if truncated {
        warnings.push(format!(
            "Sampled {topics_sampled} of {topics_total} topics in {tenant}/{namespace} (cap: \
             {MAX_OVERVIEW_TOPICS_SAMPLED}); anomalies below reflect only the sampled subset, \
             not the whole namespace."
        ));
    }

    let admin = super::admin_for_row(row, token).map_err(|e| e.message)?;

    let settings = super::stored_runtime_settings(row);
    let (anomalies, indeterminate, sample_warnings, topics_unavailable) =
        sample_overview(&admin, &tenant, &namespace, &page.items, settings.as_ref()).await;
    warnings.extend(sample_warnings);

    let report = OverviewReportDto {
        tenant,
        namespace,
        topics_sampled,
        topics_total,
        truncated,
        anomalies,
        indeterminate,
        topics_unavailable,
    };
    let mut envelope = ResultEnvelope::ok(report, BrokerSource::AdminRest);
    envelope.warnings = warnings;
    Ok(envelope)
}

/// The post-topic-list half of `build_overview`: the capability probe plus
/// per-topic sampling. Factored out (fix round 1, items 1 & 2) specifically
/// so a test can drive a real (if canned) `BrokerAdmin` through the actual
/// `.await` and `Result`/`Vec::extend` handling here — both
/// `capability_probe_anomaly` (a pure decision function) and the live
/// `fpms_topup` topic (which has no unknown fields today, and no
/// capability-probe failure to exercise) were each, on their own, unable to
/// prove this code path actually carries a failure/an indeterminate entry
/// through to the report rather than silently dropping it. Parameterized
/// over `&dyn BrokerAdmin` and an already-resolved topic list — never over
/// a `Connection` — so it cannot touch the cache either (same ruling D-A2
/// as `build_topic_detail`).
async fn sample_overview(
    admin: &dyn BrokerAdmin,
    tenant: &str,
    namespace: &str,
    items: &[TopicSummaryDto],
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> (Vec<Anomaly>, Vec<IndeterminateCheck>, Vec<String>, usize) {
    let mut anomalies = Vec::new();
    let mut indeterminate = Vec::new();
    let mut warnings = Vec::new();
    // Counted at the exact points a free-text warning below is pushed —
    // see `OverviewReportDto::topics_unavailable`'s doc.
    let mut topics_unavailable = 0usize;

    // A single, read-only capability probe, scoped to the whole namespace —
    // see the module doc for why this is `broker_version()` and not the
    // full write-capable `capability::discover`.
    let probe_result = admin.broker_version().await;
    if let Some(anomaly) = capability_probe_anomaly(&format!("{tenant}/{namespace}"), probe_result)
    {
        anomalies.push(anomaly);
    }

    // Every topic read below loads an idle topic, and Pulsar may then delete
    // it with its messages (Phase 0 V6b/V6c). So a topic, plain or
    // partitioned, is read only when opening it would need no confirm (spec
    // §4.2, as `workspace::open_topic_with` decides), from non-loading reads
    // sent once: the snapshot, the namespace policy and both topic lists. The
    // cached list only picks the topics: their layout comes from the lists
    // read now, since a partition added since it was written would otherwise
    // be loaded unseen.
    let (snapshot, policy, all, parents) = tokio::join!(
        admin.get_broker_stats_topics(),
        read_policy_before_open(admin, tenant, namespace, settings),
        admin.list_topics(tenant, namespace),
        admin.list_partitioned_topics(tenant, namespace)
    );
    let snapshot = snapshot.and_then(|raw| parse_namespace_snapshot(&raw, tenant, namespace));
    let layouts = match (&all, &parents) {
        (Ok(all), Ok(parents)) => Ok(live_layouts(all, parents)),
        (Err(error), _) | (_, Err(error)) => Err(error),
    };

    for item in items {
        let name = &item.full_name;
        let layout = match &layouts {
            Ok(layouts) => match layouts.get(name) {
                Some(Some(partitions)) => Ok((true, partitions.as_slice())),
                Some(None) => Ok((false, std::slice::from_ref(name))),
                None => Err("it is no longer in its namespace's topic lists".to_string()),
            },
            // Never the cached partition names (see above).
            Err(error)
                if item.partitions > 0
                    || parents.as_ref().is_ok_and(|parents| parents.contains(name))
                    || all.as_ref().is_ok_and(|all| {
                        all.iter().any(|topic| {
                            partition_suffix(topic).is_some_and(|(parent, _)| parent == name)
                        })
                    }) =>
            {
                Err(format!(
                    "its partitions could not be listed now ({})",
                    error.message
                ))
            }
            // shortcut: a cached row has no partitioned flag, so a parent with no partition listed
            // is judged plain (still loads nothing: its /stats is a 404); upgrade if the cache keeps it.
            Err(_) => Ok((false, std::slice::from_ref(name))),
        };
        let (partitioned, physical) = match layout {
            Ok(layout) => layout,
            Err(reason) => {
                warnings.push(format!("topic \"{name}\": not read: {reason}"));
                topics_unavailable += 1;
                continue;
            }
        };
        if let Some(warning) = not_read_reason(
            &item.full_name,
            partitioned,
            physical,
            snapshot.as_ref(),
            &policy,
        ) {
            warnings.push(warning);
            topics_unavailable += 1;
            continue;
        }
        let topic_ref = TopicRef {
            tenant: item.tenant.clone(),
            namespace: item.namespace.clone(),
            topic: item.short_name.clone(),
            persistent: item.persistent,
        };
        // Ruling B13: these topics were never opened, so the read never
        // asks for the backlog age (spec §6.1 "Age cost").
        let sampled = if partitioned {
            partitioned_findings(admin, &topic_ref).await
        } else {
            build_topic_detail(admin, &topic_ref, AgeScope::NotMeasured)
                .await
                .map(|detail| (detail.anomalies, detail.indeterminate))
        };
        match sampled {
            Ok((found, undecided)) => {
                anomalies.extend(found);
                indeterminate.extend(undecided);
            }
            Err(err) => {
                // One topic's stats being unavailable does not invalidate
                // the rest of the sample — see the module doc for why this
                // is a warning, not an Anomaly/IndeterminateCheck.
                warnings.push(format!(
                    "topic \"{}\": stats unavailable ({})",
                    item.full_name, err.message
                ));
                topics_unavailable += 1;
            }
        }
    }

    (anomalies, indeterminate, warnings, topics_unavailable)
}

/// Each topic in the live lists, folded once by `find_topic_with_partitions`'
/// rule: a partitioned topic's listed partitions (none when only its metadata
/// is left), `None` for a plain topic.
fn live_layouts(all: &[String], parents: &[String]) -> HashMap<String, Option<Vec<String>>> {
    let partitioned: HashSet<&str> = parents.iter().map(String::as_str).collect();
    fold_topics(all, parents)
        .into_iter()
        .map(|row| {
            let layout = partitioned
                .contains(row.full_name.as_str())
                .then_some(row.partition_names);
            (row.full_name, layout)
        })
        .collect()
}

/// Why a topic no session opened must be left unread (opening it would need a
/// confirm, or its partitions were all deleted), or `None` when a read is
/// safe. The reason is `classify_row`'s sentence for its load state and,
/// unless only partitioned metadata is left, why Pulsar may delete it once a
/// read loads it.
fn not_read_reason(
    full_name: &str,
    partitioned: bool,
    physical: &[String],
    snapshot: Result<&NamespaceSnapshot, &BrokerError>,
    policy: &ObserveValue<EffectiveInactivePolicy>,
) -> Option<String> {
    let (load, _, reasons) = classify_row(partitioned, physical, snapshot);
    // Opening a topic whose partitions were all deleted needs no confirm, but
    // it is not read: its `partitioned-stats` answers 200 with all-zero
    // counters (Phase 0 V6b), which would pass as a healthy, checked topic.
    if load != TopicLoadState::PartitionsDeleted && !confirm_required(load, policy) {
        return None;
    }
    // `classify_row` keeps the load state's sentence under one of these keys.
    let state = reasons
        .get("partitions")
        .or_else(|| reasons.get("metrics"))
        .map_or("", String::as_str);
    if load == TopicLoadState::PartitionsDeleted {
        return Some(format!("topic \"{full_name}\": not read: {state}"));
    }
    let risk = match (policy.status, policy.value.as_ref()) {
        (ObserveStatus::Known, Some(known)) if known.deletes => {
            "its inactive-topic policy deletes inactive topics".to_string()
        }
        // `confirm_required` asks only when a topic-level policy may differ.
        (ObserveStatus::Known, Some(_)) => {
            "its own inactive-topic policy, unread before open, may delete inactive topics"
                .to_string()
        }
        _ => format!(
            "its inactive-topic policy is unknown ({})",
            policy.reason.as_deref().unwrap_or("no reason reported")
        ),
    };
    // `broker_open_topic` answers confirmRequired for exactly these topics.
    Some(format!(
        "topic \"{full_name}\": not read: {state} Pulsar may delete it once a read loads it: \
         {risk}; open it with broker_open_idle_topic (the owner confirms; in a session from \
         broker_begin_topic_session), then read it with broker_topic_workspace"
    ))
}

/// A partitioned topic's parent has no `/stats` of its own (Pulsar answers
/// 404 "Topic not found"), so the overview reads the `partitioned-stats`
/// aggregate the opened-topic workspace reads (`workspace_query.rs`), with no
/// per-partition ledger read. The read loads every listed partition (Phase 0
/// V6c), so `sample_overview` sends it only for a topic with partitions listed
/// whose open needs no confirm; a metadata-only topic is not read, as its
/// all-zero aggregate (V6b) would pass as a healthy, checked topic.
async fn partitioned_findings(
    admin: &dyn BrokerAdmin,
    topic_ref: &TopicRef,
) -> Result<(Vec<Anomaly>, Vec<IndeterminateCheck>), BrokerError> {
    let raw = admin
        .get_partitioned_stats_aggregate_scoped(topic_ref, AgeScope::NotMeasured)
        .await?;
    let parsed =
        stats::parse_topic_stats_with_scope(&raw, stats::stats_scope_for(AgeScope::NotMeasured))?;
    Ok((
        anomaly::derive_anomalies(&topic_ref.topic, &parsed, OLDEST_BACKLOG_THRESHOLD_SECS),
        anomaly::derive_indeterminate_checks(&topic_ref.topic, &parsed),
    ))
}

#[cfg(test)]
#[path = "topic_detail_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "topic_detail_overview_tests.rs"]
mod overview_tests;

#[cfg(test)]
#[path = "topic_detail_age_scope_tests.rs"]
mod age_scope_tests;
