//! Tests for the `broker_get_overview` side of `broker::commands::topic_detail`
//! — truncation, the capability probe, and `sample_overview`'s
//! indeterminate/topics-unavailable accounting. Split out of
//! `topic_detail_tests.rs` (via `#[path]`) once that file reached the
//! 400-line cap (see the "Watch item for Task 9+" note in the phase
//! ledger) — a pure move, not a behaviour change: every test below is
//! relocated verbatim from there except where noted. Included as
//! `mod overview_tests;` from `topic_detail.rs`, so everything below is
//! that module's body directly — no `mod tests { ... }` wrapper here.

use super::*;
use crate::broker::ports::PartitionedStatsMode;

#[test]
fn truncated_when_the_cap_left_topics_unsampled() {
    assert!(overview_is_truncated(150, MAX_OVERVIEW_TOPICS_SAMPLED));
}

#[test]
fn not_truncated_when_every_topic_was_sampled() {
    assert!(!overview_is_truncated(10, 10));
    assert!(!overview_is_truncated(0, 0));
}

/// Guards the boundary itself: sampling exactly the cap when the
/// namespace holds exactly that many topics is a complete sample, not a
/// truncated one. A `>=` in place of `>` here would falsely warn on
/// every namespace whose topic count exactly equals the cap.
#[test]
fn sampling_exactly_the_total_is_not_truncated() {
    assert!(!overview_is_truncated(
        MAX_OVERVIEW_TOPICS_SAMPLED,
        MAX_OVERVIEW_TOPICS_SAMPLED
    ));
}

fn fail() -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::SourceUnavailable,
        message: "unreachable".to_string(),
        retryable: true,
    }
}

/// `broker-stats/topics` listing these `public/default` topics as loaded on
/// this broker, so `sample_overview`'s open rule lets it read them.
fn loaded(names: &[&str]) -> serde_json::Value {
    let topics: serde_json::Map<_, _> = names
        .iter()
        .map(|name| {
            (
                format!("persistent://public/default/{name}"),
                serde_json::json!({}),
            )
        })
        .collect();
    serde_json::json!({ "public/default": { "0x00000000_0xffffffff": { "persistent": topics } } })
}

#[test]
fn a_successful_probe_produces_no_anomaly() {
    assert_eq!(
        capability_probe_anomaly("public/default", Ok("4.2.4".to_string())),
        None
    );
}

#[test]
fn a_failed_probe_produces_exactly_one_capability_probe_failed_anomaly_scoped_to_the_namespace() {
    let anomaly =
        capability_probe_anomaly("public/default", Err(fail())).expect("must produce an anomaly");
    assert_eq!(anomaly.kind, AnomalyKind::CapabilityProbeFailed);
    assert_eq!(
        anomaly.topic, "public/default",
        "scoped to the namespace, not a topic"
    );
    assert_eq!(anomaly.subscription, None);
    assert_eq!(
        anomaly.observed_value, "unreachable",
        "must carry the actual probe failure, not a restatement"
    );
    assert!(anomaly.detail.contains("basic capabilities"));
}

// --- Fix round 1, item 1: prove `indeterminate` is not just carried in the
// type signature but actually reaches the caller non-empty when a field is
// genuinely absent. `CannedAdmin` (`topic_detail_tests.rs`) makes every
// consumer-side field known — though, as of whole-stage review item 2, it
// (like every topic sampled through the real pipeline) still produces one
// `BacklogOlderThanThreshold` indeterminate entry, since the topic-level
// backlog age is never trusted (Phase 1, spec §6.1) —
// and the live `fpms_topup` topic (see `tests/broker_topic_detail.rs`)
// happens to report every consumer-side field too — neither can distinguish
// the real wiring from `indeterminate: Vec::new()` hardcoded and
// `derive_indeterminate_checks` never called at all. This mock omits
// `consumers` from a subscription entirely (not `consumers: []`, which is a
// known, confirmed fact) so that check is genuinely un-answerable. ---
struct MissingConsumersAdmin {
    /// Lets one mock double serve both this item's `build_topic_detail`
    /// test and item 2's `sample_overview` test — the latter needs the
    /// capability probe to succeed so it is not conflated with the
    /// `CapabilityProbeFailed` case exercised separately below.
    broker_version_result: fn() -> Result<String, BrokerError>,
    snapshot: fn() -> Result<serde_json::Value, BrokerError>,
}

impl MissingConsumersAdmin {
    fn probe_succeeds() -> Self {
        Self {
            broker_version_result: || Ok("4.2.4".to_string()),
            snapshot: || Ok(loaded(&["x"])),
        }
    }
}

#[async_trait::async_trait]
impl BrokerAdmin for MissingConsumersAdmin {
    async fn broker_version(&self) -> Result<String, BrokerError> {
        (self.broker_version_result)()
    }
    async fn get_broker_stats_topics(&self) -> Result<serde_json::Value, BrokerError> {
        (self.snapshot)()
    }
    async fn list_clusters(&self) -> Result<Vec<String>, BrokerError> {
        Err(fail())
    }
    async fn list_tenants(&self) -> Result<Vec<String>, BrokerError> {
        Err(fail())
    }
    async fn list_namespaces(&self, _tenant: &str) -> Result<Vec<String>, BrokerError> {
        Err(fail())
    }
    async fn list_topics(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<Vec<String>, BrokerError> {
        Err(fail())
    }
    async fn list_partitioned_topics(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<Vec<String>, BrokerError> {
        Err(fail())
    }
    async fn get_topic_stats_scoped(
        &self,
        topic: &TopicRef,
        _scope: crate::broker::ports::AgeScope,
    ) -> Result<serde_json::Value, BrokerError> {
        self.get_topic_stats(topic).await
    }
    async fn get_topic_stats(&self, _topic: &TopicRef) -> Result<serde_json::Value, BrokerError> {
        Ok(serde_json::json!({
            "msgRateIn": 0.0,
            "msgRateOut": 0.0,
            "msgThroughputIn": 0.0,
            "msgThroughputOut": 0.0,
            "storageSize": 0,
            "backlogSize": 0,
            "msgInCounter": 0,
            // -1: NoBacklog, a determinate healthy fact — kept out of this
            // payload's indeterminate story on purpose, so the only
            // indeterminate entries this produces are the ones the
            // omitted `consumers` key causes.
            "oldestBacklogMessageAgeSeconds": -1,
            "subscriptions": {
                "sub-missing-consumers": {
                    "msgBacklog": 3,
                    "unackedMessages": 0,
                    "msgRateOut": 0.0,
                    "type": "Shared"
                    // No "consumers" key at all — Pulsar never reported
                    // who, if anyone, is attached.
                }
            }
        }))
    }
    async fn get_topic_internal_stats(
        &self,
        _topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError> {
        Ok(serde_json::json!({
            "entriesAddedCounter": 0,
            "numberOfEntries": 0,
            "lastConfirmedEntry": "1:0",
            "cursors": {
                "sub-missing-consumers": { "markDeletePosition": "1:0", "readPosition": "1:0", "messagesConsumedCounter": 0 }
            }
        }))
    }
    async fn list_non_persistent_topics(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<Vec<String>, BrokerError> {
        Err(fail())
    }
    async fn get_topic_partition_metadata(
        &self,
        _topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
    async fn get_topic_partitioned_stats(
        &self,
        _topic: &TopicRef,
        _mode: PartitionedStatsMode,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
    async fn get_latest_schema(&self, _topic: &TopicRef) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
    async fn get_schema_version(
        &self,
        _topic: &TopicRef,
        _version: u64,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
    async fn get_namespace_retention(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
    async fn get_namespace_message_ttl(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
    async fn get_namespace_backlog_quota_map(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
}

#[tokio::test]
async fn build_topic_detail_derives_indeterminate_checks_from_an_absent_field() {
    let topic_ref = TopicRef {
        tenant: "public".into(),
        namespace: "default".into(),
        topic: "canned-topic".into(),
        persistent: true,
    };
    let detail = build_topic_detail(
        &MissingConsumersAdmin::probe_succeeds(),
        &topic_ref,
        crate::broker::ports::AgeScope::Measured,
    )
    .await
    .expect("canned detail");

    // No anomaly: `derive_anomalies` never raises `BacklogWithNoConsumer`
    // from an *absent* `consumers` key — only from a confirmed-empty one
    // (see `CannedAdmin`'s test in `topic_detail_tests.rs`). This payload's
    // backlog is known but its consumers are not, which is exactly the
    // indeterminate case, not an anomaly.
    assert!(detail.anomalies.is_empty(), "got {:?}", detail.anomalies);

    assert!(
        detail
            .indeterminate
            .iter()
            .any(|i| i.kind == AnomalyKind::BacklogWithNoConsumer
                && i.subscription.as_deref() == Some("sub-missing-consumers")),
        "expected a BacklogWithNoConsumer indeterminate entry for sub-missing-consumers, got {:?}",
        detail.indeterminate
    );
    assert!(
        detail.indeterminate.iter().any(|i| i.kind == AnomalyKind::ConsumerBlockedOnUnacked
            && i.subscription.as_deref() == Some("sub-missing-consumers")),
        "expected a ConsumerBlockedOnUnacked indeterminate entry for sub-missing-consumers, got {:?}",
        detail.indeterminate
    );
}

// --- Fix round 1, item 2: `CapabilityProbeFailed` must travel through the
// real `.await` call site in `sample_overview`, not just through the pure
// `capability_probe_anomaly` decision function. This mock's `stats`/
// `internalStats`/topic-listing calls all succeed; only `broker_version`
// fails — proving the capability probe's failure is what produced the
// anomaly, and that per-topic sampling still runs normally around it. ---
struct CapabilityFailingAdmin;

#[async_trait::async_trait]
impl BrokerAdmin for CapabilityFailingAdmin {
    async fn broker_version(&self) -> Result<String, BrokerError> {
        Err(fail())
    }
    async fn get_broker_stats_topics(&self) -> Result<serde_json::Value, BrokerError> {
        Ok(loaded(&["x"]))
    }
    async fn list_clusters(&self) -> Result<Vec<String>, BrokerError> {
        Ok(vec!["standalone".to_string()])
    }
    async fn list_tenants(&self) -> Result<Vec<String>, BrokerError> {
        Ok(vec!["public".to_string()])
    }
    async fn list_namespaces(&self, _tenant: &str) -> Result<Vec<String>, BrokerError> {
        Ok(vec!["public/default".to_string()])
    }
    async fn list_topics(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<Vec<String>, BrokerError> {
        Ok(vec!["persistent://public/default/x".to_string()])
    }
    async fn list_partitioned_topics(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<Vec<String>, BrokerError> {
        Ok(vec![])
    }
    async fn get_topic_stats_scoped(
        &self,
        topic: &TopicRef,
        _scope: crate::broker::ports::AgeScope,
    ) -> Result<serde_json::Value, BrokerError> {
        self.get_topic_stats(topic).await
    }
    async fn get_topic_stats(&self, _topic: &TopicRef) -> Result<serde_json::Value, BrokerError> {
        Ok(serde_json::json!({ "subscriptions": {}, "oldestBacklogMessageAgeSeconds": -1 }))
    }
    async fn get_topic_internal_stats(
        &self,
        _topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError> {
        Ok(serde_json::json!({ "cursors": {} }))
    }
    async fn list_non_persistent_topics(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<Vec<String>, BrokerError> {
        Err(fail())
    }
    async fn get_topic_partition_metadata(
        &self,
        _topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
    async fn get_topic_partitioned_stats(
        &self,
        _topic: &TopicRef,
        _mode: PartitionedStatsMode,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
    async fn get_latest_schema(&self, _topic: &TopicRef) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
    async fn get_schema_version(
        &self,
        _topic: &TopicRef,
        _version: u64,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
    async fn get_namespace_retention(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
    async fn get_namespace_message_ttl(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
    async fn get_namespace_backlog_quota_map(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
}

fn one_topic_item() -> TopicSummaryDto {
    TopicSummaryDto {
        full_name: "persistent://public/default/x".to_string(),
        short_name: "x".to_string(),
        tenant: "public".to_string(),
        namespace: "default".to_string(),
        persistent: true,
        partitions: 0,
        partition_names: Vec::new(),
    }
}

#[tokio::test]
async fn sample_overview_reports_capability_probe_failed_through_the_real_await() {
    let items = vec![one_topic_item()];
    let (anomalies, indeterminate, warnings, topics_unavailable) =
        sample_overview(&CapabilityFailingAdmin, "public", "default", &items, None).await;

    assert_eq!(anomalies.len(), 1, "got {anomalies:?}");
    assert_eq!(anomalies[0].kind, AnomalyKind::CapabilityProbeFailed);
    assert_eq!(anomalies[0].topic, "public/default");
    // The topic-level backlog age is never trusted (Phase 1, spec §6.1), so
    // the sampled topic's `oldestBacklogMessageAgeSeconds: -1` reading
    // surfaces as indeterminate rather than
    // silently vanishing — this is unrelated to the capability probe
    // failure under test, but it is what the real pipeline now always does.
    assert_eq!(indeterminate.len(), 1, "got {indeterminate:?}");
    assert_eq!(
        indeterminate[0].kind,
        AnomalyKind::BacklogOlderThanThreshold
    );
    assert_eq!(indeterminate[0].subscription, None);
    // The per-topic loop still ran normally around the failed probe: the
    // one sampled topic's stats succeeded, so there is no "stats
    // unavailable" warning either.
    assert!(warnings.is_empty(), "got {warnings:?}");
    assert_eq!(
        topics_unavailable, 0,
        "the one sampled topic's stats succeeded"
    );
}

#[tokio::test]
async fn sample_overview_carries_indeterminate_checks_from_a_sampled_topic_into_the_report() {
    let items = vec![one_topic_item()];
    let (anomalies, indeterminate, warnings, topics_unavailable) = sample_overview(
        &MissingConsumersAdmin::probe_succeeds(),
        "public",
        "default",
        &items,
        None,
    )
    .await;

    assert!(anomalies.is_empty(), "got {anomalies:?}");
    assert!(warnings.is_empty(), "got {warnings:?}");
    assert_eq!(
        topics_unavailable, 0,
        "the one sampled topic's stats succeeded"
    );
    assert!(
        indeterminate
            .iter()
            .any(|i| i.kind == AnomalyKind::BacklogWithNoConsumer
                && i.subscription.as_deref() == Some("sub-missing-consumers")),
        "expected the sampled topic's indeterminate entries to reach the overview report, got {:?}",
        indeterminate
    );
    assert!(
        indeterminate
            .iter()
            .any(|i| i.kind == AnomalyKind::ConsumerBlockedOnUnacked
                && i.subscription.as_deref() == Some("sub-missing-consumers")),
        "got {:?}",
        indeterminate
    );
}

/// The open rule's unknown load state (spec §4.2): with no stats snapshot
/// and no readable inactive-topic policy the topic may be idle, and Pulsar
/// may delete it once a read loads it, so it is left unread, counted, and
/// named with both reasons.
#[tokio::test]
async fn sample_overview_leaves_a_topic_of_unknown_load_state_unread_and_says_why() {
    let admin = MissingConsumersAdmin {
        snapshot: || Err(fail()),
        ..MissingConsumersAdmin::probe_succeeds()
    };
    let (anomalies, indeterminate, warnings, topics_unavailable) =
        sample_overview(&admin, "public", "default", &[one_topic_item()], None).await;

    // A read would have produced this mock's indeterminate checks.
    assert!(anomalies.is_empty(), "got {anomalies:?}");
    assert!(
        indeterminate.is_empty(),
        "the topic was read: {indeterminate:?}"
    );
    assert_eq!(topics_unavailable, 1);
    assert_eq!(warnings.len(), 1, "got {warnings:?}");
    assert!(
        warnings[0].starts_with(
            "topic \"persistent://public/default/x\": not read: Broker stats snapshot unavailable ("
        ) && warnings[0].contains("its inactive-topic policy is unknown ("),
        "got {warnings:?}"
    );
}

// --- Phase A final review, finding 1: the Overview panel rendered "Every
// check ran and found nothing wrong" while a per-topic stats failure sat in
// `warnings` right above it — the free-text warning `topic_detail.rs:326`
// pushes has no determinate field a caller can reason about. `topics_total`
// counts every topic whose stats fetch failed during sampling, so
// `FindingsSection` can suppress the all-clear claim instead of just
// hoping a caller reads the warning text. This double mixes one topic
// whose stats succeed with one whose stats fail, so the count this proves
// is a real tally of failures, not just "non-zero because everything
// failed" (which a naive `!warnings.is_empty()` boolean could also pass). --
struct PartlyUnavailableAdmin;

#[async_trait::async_trait]
impl BrokerAdmin for PartlyUnavailableAdmin {
    async fn broker_version(&self) -> Result<String, BrokerError> {
        Ok("4.2.4".to_string())
    }
    async fn get_broker_stats_topics(&self) -> Result<serde_json::Value, BrokerError> {
        Ok(loaded(&["ok", "unavailable"]))
    }
    async fn list_clusters(&self) -> Result<Vec<String>, BrokerError> {
        Err(fail())
    }
    async fn list_tenants(&self) -> Result<Vec<String>, BrokerError> {
        Err(fail())
    }
    async fn list_namespaces(&self, _tenant: &str) -> Result<Vec<String>, BrokerError> {
        Err(fail())
    }
    async fn list_topics(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<Vec<String>, BrokerError> {
        Err(fail())
    }
    async fn list_partitioned_topics(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<Vec<String>, BrokerError> {
        Err(fail())
    }
    async fn get_topic_stats_scoped(
        &self,
        topic: &TopicRef,
        _scope: crate::broker::ports::AgeScope,
    ) -> Result<serde_json::Value, BrokerError> {
        self.get_topic_stats(topic).await
    }
    async fn get_topic_stats(&self, topic: &TopicRef) -> Result<serde_json::Value, BrokerError> {
        if topic.topic == "unavailable" {
            return Err(fail());
        }
        Ok(serde_json::json!({ "subscriptions": {}, "oldestBacklogMessageAgeSeconds": -1 }))
    }
    async fn get_topic_internal_stats(
        &self,
        _topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError> {
        Ok(serde_json::json!({ "cursors": {} }))
    }
    async fn list_non_persistent_topics(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<Vec<String>, BrokerError> {
        Err(fail())
    }
    async fn get_topic_partition_metadata(
        &self,
        _topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
    async fn get_topic_partitioned_stats(
        &self,
        _topic: &TopicRef,
        _mode: PartitionedStatsMode,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
    async fn get_latest_schema(&self, _topic: &TopicRef) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
    async fn get_schema_version(
        &self,
        _topic: &TopicRef,
        _version: u64,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
    async fn get_namespace_retention(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
    async fn get_namespace_message_ttl(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
    async fn get_namespace_backlog_quota_map(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
    }
}

fn two_topic_items() -> Vec<TopicSummaryDto> {
    vec![
        TopicSummaryDto {
            full_name: "persistent://public/default/ok".to_string(),
            short_name: "ok".to_string(),
            tenant: "public".to_string(),
            namespace: "default".to_string(),
            persistent: true,
            partitions: 0,
            partition_names: Vec::new(),
        },
        TopicSummaryDto {
            full_name: "persistent://public/default/unavailable".to_string(),
            short_name: "unavailable".to_string(),
            tenant: "public".to_string(),
            namespace: "default".to_string(),
            persistent: true,
            partitions: 0,
            partition_names: Vec::new(),
        },
    ]
}

#[tokio::test]
async fn sample_overview_counts_exactly_the_topics_whose_stats_fetch_failed() {
    let items = two_topic_items();
    let (anomalies, indeterminate, warnings, topics_unavailable) =
        sample_overview(&PartlyUnavailableAdmin, "public", "default", &items, None).await;

    assert!(anomalies.is_empty(), "got {anomalies:?}");
    // The topic-level backlog age is never trusted (Phase 1, spec §6.1), so
    // the "ok" topic's threshold check is indeterminate — unrelated to the
    // "unavailable" topic under test.
    assert_eq!(indeterminate.len(), 1, "got {indeterminate:?}");
    assert_eq!(
        indeterminate[0].kind,
        AnomalyKind::BacklogOlderThanThreshold
    );
    assert_eq!(indeterminate[0].topic, "ok");
    assert_eq!(warnings.len(), 1, "got {warnings:?}");
    assert!(warnings[0].contains("unavailable"), "got {warnings:?}");
    assert_eq!(
        topics_unavailable, 1,
        "exactly one of the two sampled topics failed"
    );
}
