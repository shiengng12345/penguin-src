//! Tests for `broker::commands::topic_detail`'s `build_topic_detail` path,
//! split into their own file (via `#[path]`) so `topic_detail.rs` stays
//! under the 400-line module cap — the same reason `broker::anomaly` splits
//! into `anomaly_tests.rs`. Included as `mod tests;` from `topic_detail.rs`.
//!
//! Overview-level tests (truncation, the capability probe, and
//! `sample_overview`'s indeterminate/topics-unavailable accounting) moved
//! out to `topic_detail_overview_tests.rs` when this file reached the cap —
//! see that file's own module doc.

use super::*;
use crate::broker::ports::PartitionedStatsMode;
use std::sync::{Arc, Mutex};

fn fail() -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::SourceUnavailable,
        message: "unreachable".to_string(),
        retryable: true,
    }
}

/// A trait double whose every method fails, used only to prove
/// `build_topic_detail` propagates a fetch failure as `Err` rather than
/// panicking or silently producing an empty/default detail. No real
/// `BrokerAdmin` mock existed anywhere in this codebase before this
/// test; every other broker test either exercises `PulsarAdminRest`
/// directly against the live broker, or (like `read_through_cache`)
/// never calls a `BrokerAdmin` method that could plausibly fail this
/// way in isolation.
struct FailingAdmin;

#[async_trait::async_trait]
impl BrokerAdmin for FailingAdmin {
    async fn broker_version(&self) -> Result<String, BrokerError> {
        Err(fail())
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
        Err(fail())
    }
    async fn get_topic_internal_stats(
        &self,
        _topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail())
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
async fn build_topic_detail_propagates_a_stats_fetch_failure_instead_of_swallowing_it() {
    let topic_ref = TopicRef {
        tenant: "public".into(),
        namespace: "default".into(),
        topic: "x".into(),
        persistent: true,
    };
    let err = build_topic_detail(
        &FailingAdmin,
        &topic_ref,
        crate::broker::ports::AgeScope::Measured,
    )
    .await
    .expect_err("must be Err, never a fabricated detail");
    assert_eq!(err.message, "unreachable");
}

/// A trait double that returns fixed, hand-built `stats`/`internalStats`
/// payloads engineered to trip a `BacklogWithNoConsumer` anomaly and (via
/// `oldestBacklogMessageAgeSeconds: 7200`, above `OLDEST_BACKLOG_THRESHOLD_SECS`)
/// exercise the `BacklogOlderThanThreshold` check. The live broker's own
/// topics (see `tests/broker_topic_detail.rs`) currently carry no backlog at
/// all, so an equality check against independently-derived anomalies there
/// is always comparing two empty lists — it would not catch a wiring bug
/// (wrong threshold, wrong topic name, a dropped
/// `derive_indeterminate_checks` call) that happened to still produce an
/// empty result. This canned payload is what actually exercises
/// `build_topic_detail`'s wiring end to end, independent of what the live
/// broker's business data happens to look like today.
///
/// Phase 1 (spec §6.1): `parse_topic_stats_with_scope` never trusts the
/// topic-level `oldestBacklogMessageAgeSeconds`, whatever the scope — so
/// however old this payload claims it is, `derive_anomalies`/
/// `derive_indeterminate_checks` must not treat it as measured. The `BacklogOlderThanThreshold` check therefore
/// never fires through this real pipeline; it shows up as an
/// `IndeterminateCheck` instead (see the test below) — that is the fix, not
/// a gap in this double.
struct CannedAdmin;

#[async_trait::async_trait]
impl BrokerAdmin for CannedAdmin {
    async fn broker_version(&self) -> Result<String, BrokerError> {
        Err(fail())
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
            "msgRateIn": 1.0,
            "msgRateOut": 0.5,
            "msgThroughputIn": 10.0,
            "msgThroughputOut": 5.0,
            "storageSize": 100,
            "backlogSize": 5,
            "msgInCounter": 20,
            // Above OLDEST_BACKLOG_THRESHOLD_SECS (3600) — but the topic-level
            // age is never trusted (Phase 1, spec §6.1): it surfaces as an
            // IndeterminateCheck, not an anomaly.
            "oldestBacklogMessageAgeSeconds": 7200,
            "subscriptions": {
                "sub-a": {
                    "msgBacklog": 5,
                    "unackedMessages": 0,
                    "msgRateOut": 0.0,
                    "type": "Shared",
                    // Confirmed empty (not absent) — a known backlog
                    // with zero attached consumers must trip
                    // BacklogWithNoConsumer.
                    "consumers": []
                }
            }
        }))
    }
    async fn get_topic_internal_stats(
        &self,
        _topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError> {
        Ok(serde_json::json!({
            "entriesAddedCounter": 20,
            "numberOfEntries": 20,
            "lastConfirmedEntry": "1:5",
            "cursors": {
                "sub-a": { "markDeletePosition": "1:0", "readPosition": "1:1", "messagesConsumedCounter": 0 }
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
async fn build_topic_detail_derives_an_anomaly_and_an_indeterminate_check_from_a_canned_payload() {
    let topic_ref = TopicRef {
        tenant: "public".into(),
        namespace: "default".into(),
        topic: "canned-topic".into(),
        persistent: true,
    };
    let detail = build_topic_detail(
        &CannedAdmin,
        &topic_ref,
        crate::broker::ports::AgeScope::Measured,
    )
    .await
    .expect("canned detail");

    assert_eq!(detail.topic, "canned-topic");
    assert_eq!(detail.stats.subscriptions.len(), 1);
    assert_eq!(detail.internal.cursors.len(), 1);
    assert_eq!(detail.internal.cursors[0].subscription, "sub-a");
    // Position is parsed structurally, not passed through as a string —
    // proves `internal` really is the parsed `InternalStats`, not the
    // raw JSON reflected back.
    assert_eq!(detail.internal.cursors[0].read_position.ledger_id, 1);
    assert_eq!(detail.internal.cursors[0].read_position.entry_id, 1);

    assert!(
        detail
            .anomalies
            .iter()
            .any(|a| a.kind == AnomalyKind::BacklogWithNoConsumer),
        "got {:?}",
        detail.anomalies
    );
    // `oldestBacklogMessageAgeSeconds: 7200` in the canned payload above is
    // past the threshold, but the topic-level age is never trusted (Phase 1,
    // spec §6.1) — so that reading is never treated as measured. `BacklogOlderThanThreshold` must not appear as an
    // anomaly here...
    assert!(
        !detail
            .anomalies
            .iter()
            .any(|a| a.kind == AnomalyKind::BacklogOlderThanThreshold),
        "an unrequested backlog age must never raise BacklogOlderThanThreshold, got {:?}",
        detail.anomalies
    );
    // ...and the check must not silently vanish either: it has to appear as
    // an indeterminate check instead, so an empty `indeterminate` never
    // reads as "every check ran and found nothing" when this one never ran.
    assert!(
        detail
            .indeterminate
            .iter()
            .any(|c| c.kind == AnomalyKind::BacklogOlderThanThreshold && c.subscription.is_none()),
        "got {:?}",
        detail.indeterminate
    );
}

#[test]
fn b1_schema_and_namespace_policy_fixtures_preserve_raw_unknown_fields_and_scope() {
    let latest: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/broker/observe-b1/latest-schema-success-synthetic-unverified.json"
    ))
    .expect("synthetic-unverified schema fixture is valid JSON");
    let parsed_latest = parse_schema_observation(&latest, None).expect("latest schema parses");
    assert_eq!(parsed_latest.requested_version, None);
    assert_eq!(parsed_latest.reported_version, Some(7));
    assert_eq!(parsed_latest.raw, latest);

    let missing: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/broker/observe-b1/latest-schema-missing-fields-synthetic-unverified.json"
    ))
    .expect("synthetic-unverified missing schema fixture is valid JSON");
    let parsed_missing = parse_schema_observation(&missing, None).expect("missing fields parse");
    assert_eq!(parsed_missing.reported_version, None);
    assert_eq!(parsed_missing.raw, missing);

    let large_version = serde_json::json!({"version": u64::MAX});
    let large = parse_schema_observation(&large_version, Some(u64::MAX))
        .expect("large schema version parses without narrowing");
    let wire = serde_json::to_value(&large).expect("schema observation serialises");
    assert_eq!(wire["requestedVersion"], u64::MAX.to_string());
    assert_eq!(wire["reportedVersion"], u64::MAX.to_string());

    let request_from_string: TopicObserveRequestDto = serde_json::from_value(serde_json::json!({
        "schemaVersion": u64::MAX.to_string()
    }))
    .expect("precision-safe schema request string parses");
    assert_eq!(request_from_string.schema_version, Some(u64::MAX));

    let policy_cases = [
        (
            NamespacePolicyKind::Retention,
            "namespace-retention-success-synthetic-unverified.json",
        ),
        (
            NamespacePolicyKind::MessageTtl,
            "namespace-message-ttl-success-synthetic-unverified.json",
        ),
        (
            NamespacePolicyKind::BacklogQuotaMap,
            "namespace-backlog-quota-success-synthetic-unverified.json",
        ),
    ];
    for (kind, filename) in policy_cases {
        let path = format!("../../../../tests/fixtures/broker/observe-b1/{filename}");
        let raw: serde_json::Value = match filename {
            "namespace-retention-success-synthetic-unverified.json" => serde_json::from_str(
                include_str!(
                    "../../../../tests/fixtures/broker/observe-b1/namespace-retention-success-synthetic-unverified.json"
                ),
            ),
            "namespace-message-ttl-success-synthetic-unverified.json" => serde_json::from_str(
                include_str!(
                    "../../../../tests/fixtures/broker/observe-b1/namespace-message-ttl-success-synthetic-unverified.json"
                ),
            ),
            _ => serde_json::from_str(include_str!(
                "../../../../tests/fixtures/broker/observe-b1/namespace-backlog-quota-success-synthetic-unverified.json"
            )),
        }
        .expect("synthetic-unverified policy fixture is valid JSON");
        let parsed = parse_namespace_policy(&raw, kind).expect("policy parses");
        assert_eq!(parsed.scope, NamespacePolicyScope::Namespace, "{path}");
        assert_eq!(parsed.kind, kind, "{path}");
        assert_eq!(parsed.raw, raw, "{path}");
    }
}

#[tokio::test]
async fn b1_observations_are_not_requested_by_default_and_capability_unknown_is_not_probed() {
    let topic_ref = TopicRef {
        tenant: "public".into(),
        namespace: "default".into(),
        topic: "canned-topic".into(),
        persistent: true,
    };
    let default_detail = build_topic_detail_with_observe(
        &CannedAdmin,
        &topic_ref,
        &TopicObserveRequestDto::default(),
    )
    .await
    .expect("base detail should still be available");
    assert_eq!(
        default_detail.observe.partitioned_stats.status,
        ObserveStatus::NotRequested
    );
    assert_eq!(
        default_detail.observe.latest_schema.status,
        ObserveStatus::NotRequested
    );

    let gated = TopicObserveRequestDto {
        non_persistent_topics: true,
        non_persistent_capability_known: false,
        latest_schema: true,
        schema_capability_known: false,
        schema_version: Some(7),
        ..TopicObserveRequestDto::default()
    };
    let gated_detail = build_topic_detail_with_observe(&CannedAdmin, &topic_ref, &gated)
        .await
        .expect("base detail should still be available");
    assert_eq!(
        gated_detail.observe.non_persistent_topics.status,
        ObserveStatus::Unsupported
    );
    assert_eq!(
        gated_detail.observe.latest_schema.status,
        ObserveStatus::Unsupported
    );
    assert_eq!(
        gated_detail.observe.schema_version.status,
        ObserveStatus::Unsupported
    );
    assert_eq!(
        gated_detail.observe.partitioned_stats.status,
        ObserveStatus::NotRequested
    );
}

#[derive(Clone)]
struct ObserveAdmin {
    calls: Arc<Mutex<Vec<String>>>,
    failure: Option<(&'static str, BrokerErrorCode)>,
}

impl ObserveAdmin {
    fn new() -> Self {
        Self {
            calls: Arc::new(Mutex::new(Vec::new())),
            failure: None,
        }
    }

    fn failing(operation: &'static str, code: BrokerErrorCode) -> Self {
        Self {
            failure: Some((operation, code)),
            ..Self::new()
        }
    }

    fn optional(&self, operation: &'static str) -> Result<(), BrokerError> {
        self.calls.lock().unwrap().push(operation.to_string());
        if self.failure.map(|(name, _)| name) == Some(operation) {
            let code = self.failure.unwrap().1;
            return Err(BrokerError {
                code,
                message: format!("{operation} failed"),
                retryable: false,
            });
        }
        Ok(())
    }

    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }
}

#[async_trait::async_trait]
impl BrokerAdmin for ObserveAdmin {
    async fn broker_version(&self) -> Result<String, BrokerError> {
        Err(fail())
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
            "msgRateIn": 1.0,
            "msgRateOut": 0.0,
            "storageSize": 10,
            "backlogSize": 0,
            "msgInCounter": 1,
            "subscriptions": {}
        }))
    }
    async fn get_topic_internal_stats(
        &self,
        _topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError> {
        Ok(serde_json::json!({
            "entriesAddedCounter": 1,
            "numberOfEntries": 1,
            "lastConfirmedEntry": "1:0",
            "cursors": {}
        }))
    }
    async fn list_non_persistent_topics(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<Vec<String>, BrokerError> {
        self.optional("nonPersistentTopics")?;
        Ok(vec!["non-persistent://public/default/ephemeral".to_string()])
    }
    async fn get_topic_partition_metadata(
        &self,
        _topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError> {
        self.optional("partitionMetadata")?;
        Ok(serde_json::from_str(include_str!(
            "../../../../tests/fixtures/broker/observe-b1/partition-metadata-success-synthetic-unverified.json"
        ))
        .unwrap())
    }
    async fn get_topic_partitioned_stats(
        &self,
        _topic: &TopicRef,
        _mode: PartitionedStatsMode,
    ) -> Result<serde_json::Value, BrokerError> {
        self.optional("partitionedStats")?;
        Ok(serde_json::from_str(include_str!(
            "../../../../tests/fixtures/broker/observe-b1/partitioned-stats-success-synthetic-unverified.json"
        ))
        .unwrap())
    }
    async fn get_latest_schema(&self, _topic: &TopicRef) -> Result<serde_json::Value, BrokerError> {
        self.optional("latestSchema")?;
        Ok(serde_json::from_str(include_str!(
            "../../../../tests/fixtures/broker/observe-b1/latest-schema-success-synthetic-unverified.json"
        ))
        .unwrap())
    }
    async fn get_schema_version(
        &self,
        _topic: &TopicRef,
        _version: u64,
    ) -> Result<serde_json::Value, BrokerError> {
        self.optional("schemaVersion")?;
        Ok(serde_json::from_str(include_str!(
            "../../../../tests/fixtures/broker/observe-b1/schema-version-success-synthetic-unverified.json"
        ))
        .unwrap())
    }
    async fn get_namespace_retention(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<serde_json::Value, BrokerError> {
        self.optional("namespaceRetention")?;
        Ok(serde_json::from_str(include_str!(
            "../../../../tests/fixtures/broker/observe-b1/namespace-retention-success-synthetic-unverified.json"
        ))
        .unwrap())
    }
    async fn get_namespace_message_ttl(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<serde_json::Value, BrokerError> {
        self.optional("namespaceMessageTtl")?;
        Ok(serde_json::from_str(include_str!(
            "../../../../tests/fixtures/broker/observe-b1/namespace-message-ttl-success-synthetic-unverified.json"
        ))
        .unwrap())
    }
    async fn get_namespace_backlog_quota_map(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<serde_json::Value, BrokerError> {
        self.optional("namespaceBacklogQuotaMap")?;
        Ok(serde_json::from_str(include_str!(
            "../../../../tests/fixtures/broker/observe-b1/namespace-backlog-quota-success-synthetic-unverified.json"
        ))
        .unwrap())
    }
}

fn observe_topic(persistent: bool) -> TopicRef {
    TopicRef {
        tenant: "public".into(),
        namespace: "default".into(),
        topic: "orders".into(),
        persistent,
    }
}

#[tokio::test]
async fn b1_full_observe_request_calls_only_registered_reads_and_preserves_each_value() {
    let admin = ObserveAdmin::new();
    let request = TopicObserveRequestDto {
        non_persistent_topics: true,
        non_persistent_capability_known: true,
        partition_metadata: true,
        partitioned_stats_mode: Some(PartitionedStatsMode::PerPartition),
        schema_capability_known: true,
        latest_schema: true,
        schema_version: Some(7),
        namespace_policies: true,
    };

    let observe = build_topic_observations(&admin, &observe_topic(true), &request).await;

    assert_eq!(observe.non_persistent_topics.status, ObserveStatus::Known);
    assert_eq!(observe.partition_metadata.status, ObserveStatus::Known);
    assert_eq!(observe.partitioned_stats.status, ObserveStatus::Known);
    assert_eq!(observe.latest_schema.status, ObserveStatus::Known);
    assert_eq!(observe.schema_version.status, ObserveStatus::Known);
    assert_eq!(observe.namespace_retention.status, ObserveStatus::Known);
    assert_eq!(observe.namespace_message_ttl.status, ObserveStatus::Known);
    assert_eq!(
        observe.namespace_backlog_quota_map.status,
        ObserveStatus::Known
    );
    assert_eq!(
        observe
            .partition_metadata
            .value
            .as_ref()
            .unwrap()
            .partitions,
        Some(2)
    );
    assert_eq!(
        observe
            .partitioned_stats
            .value
            .as_ref()
            .unwrap()
            .returned_partition_count,
        Some(2)
    );
    assert_eq!(
        observe
            .schema_version
            .value
            .as_ref()
            .unwrap()
            .requested_version,
        Some(7)
    );
    assert_eq!(
        admin.calls(),
        vec![
            "nonPersistentTopics",
            "partitionMetadata",
            "partitionedStats",
            "latestSchema",
            "schemaVersion",
            "namespaceRetention",
            "namespaceMessageTtl",
            "namespaceBacklogQuotaMap",
        ]
    );
}

#[tokio::test]
async fn b1_unknown_capabilities_and_non_persistent_topics_fail_closed_without_probes() {
    let admin = ObserveAdmin::new();
    let request = TopicObserveRequestDto {
        non_persistent_topics: true,
        non_persistent_capability_known: false,
        partition_metadata: true,
        partitioned_stats_mode: Some(PartitionedStatsMode::Aggregate),
        schema_capability_known: false,
        latest_schema: true,
        schema_version: Some(7),
        namespace_policies: false,
    };
    let observe = build_topic_observations(&admin, &observe_topic(false), &request).await;

    assert_eq!(
        observe.non_persistent_topics.status,
        ObserveStatus::Unsupported
    );
    assert_eq!(
        observe.partition_metadata.status,
        ObserveStatus::Unsupported
    );
    assert_eq!(observe.partitioned_stats.status, ObserveStatus::Unsupported);
    assert_eq!(observe.latest_schema.status, ObserveStatus::Unsupported);
    assert_eq!(observe.schema_version.status, ObserveStatus::Unsupported);
    assert_eq!(
        observe.namespace_retention.status,
        ObserveStatus::NotRequested
    );
    assert!(
        admin.calls().is_empty(),
        "unknown/invalid reads must not probe"
    );
}

#[tokio::test]
async fn b1_optional_errors_stay_on_their_section_and_keep_the_base_detail_usable() {
    let admin = ObserveAdmin::failing("latestSchema", BrokerErrorCode::Forbidden);
    let request = TopicObserveRequestDto {
        latest_schema: true,
        schema_capability_known: true,
        namespace_policies: true,
        ..TopicObserveRequestDto::default()
    };
    let detail = build_topic_detail_with_observe(&admin, &observe_topic(true), &request)
        .await
        .expect("optional observe failure must not fail the base detail");

    assert_eq!(detail.topic, "orders");
    assert_eq!(
        detail.observe.latest_schema.status,
        ObserveStatus::Forbidden
    );
    assert_eq!(
        detail.observe.namespace_retention.status,
        ObserveStatus::Known
    );
    assert_eq!(
        detail.observe.namespace_message_ttl.status,
        ObserveStatus::Known
    );
}

#[tokio::test]
async fn b1_auth_and_forbidden_errors_map_without_becoming_unknown() {
    for (code, expected) in [
        (
            BrokerErrorCode::AuthenticationFailed,
            ObserveStatus::Unauthorized,
        ),
        (BrokerErrorCode::Forbidden, ObserveStatus::Forbidden),
    ] {
        let admin = ObserveAdmin::failing("namespaceRetention", code);
        let request = TopicObserveRequestDto {
            namespace_policies: true,
            ..TopicObserveRequestDto::default()
        };
        let observe = build_topic_observations(&admin, &observe_topic(true), &request).await;
        assert_eq!(observe.namespace_retention.status, expected);
    }
}

/// A broker whose `orders` in `domain` is partitioned, both partitions listed and loaded; its
/// `partitioned-stats` answers `stats`. The detail read of it, and every request it sent.
async fn partitioned_detail(
    domain: &'static str,
    stats: serde_json::Value,
) -> (ResultEnvelope<TopicDetailDto>, Vec<String>) {
    use crate::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
    use crate::ops::http::mock::{serve, Resp};
    use serde_json::json;
    let name = |short: &str| format!("{domain}://public/default/{short}");
    let partitions = [name("orders-partition-0"), name("orders-partition-1")];
    let loaded: serde_json::Map<String, serde_json::Value> =
        partitions.iter().map(|p| (p.clone(), json!({}))).collect();
    let snapshot = json!({ "public/default": { "0x00000000_0xffffffff": { domain: loaded } } });
    let (lists, parents) = (json!(partitions), json!([name("orders")]));
    let base = format!("/admin/v2/{domain}/public/default");
    let broker = serve(move |req| {
        let path = req.path.split('?').next().unwrap_or_default();
        match path.strip_prefix(base.as_str()) {
            Some("") => Resp::json(200, lists.clone()),
            Some("/partitioned") => Resp::json(200, parents.clone()),
            Some("/orders/partitioned-stats") => Resp::json(200, stats.clone()),
            _ if path == "/admin/v2/broker-stats/topics" => Resp::json(200, snapshot.clone()),
            _ => Resp::json(404, json!({ "reason": "not part of the fixture" })),
        }
    })
    .await;
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).expect("adapter");
    let topic = observe_topic(domain == "persistent");
    let envelope =
        read_topic_detail(&admin, &topic, None, &TopicObserveRequestDto::default()).await;
    let sent = broker.requests().into_iter().map(|req| req.path).collect();
    (envelope, sent)
}

/// Pulsar leaves a partition whose read failed out of `partitions` and out of the aggregate
/// alike: with fewer answered than the topic has, or either count unknown, "stats" and the
/// findings drawn from it are lower bounds, and the detail says so (the queue view's rule).
#[tokio::test]
async fn a_partitioned_detail_says_its_totals_are_lower_bounds_when_a_partition_did_not_answer() {
    use serde_json::json;
    let entry = json!({ "subscriptions": {} });
    let p = |index: u32| format!("persistent://public/default/orders-partition-{index}");
    let cases = [
        (
            json!({ "metadata": { "partitions": 2 }, "subscriptions": {}, "partitions": { p(0): entry, p(1): entry } }),
            None,
        ),
        (
            json!({ "metadata": { "partitions": 2 }, "subscriptions": {}, "partitions": { p(0): entry } }),
            Some("only 1 of 2 partitions answered"),
        ),
        (
            json!({ "subscriptions": {}, "partitions": { p(0): entry } }),
            Some("how many of its partitions answered is unknown"),
        ),
    ];
    for (stats, answered) in cases {
        let (envelope, _) = partitioned_detail("persistent", stats).await;
        assert!(envelope.error.is_none(), "{:?}", envelope.error);
        let lower = envelope
            .warnings
            .iter()
            .find(|w| w.contains("lower bounds"));
        let expected = answered.map(|answered| {
            format!(
                "topic \"persistent://public/default/orders\": {answered}: \"stats\" and its \
                 findings are lower bounds"
            )
        });
        assert_eq!(lower, expected.as_ref(), "{:?}", envelope.warnings);
    }
}

/// The detail reads a partitioned topic per partition, which Penguin registers only for
/// persistent topics: a non-persistent one is refused as not supported here, in plain words,
/// before any read of it.
#[tokio::test]
async fn a_non_persistent_partitioned_detail_is_refused_before_any_read_of_it() {
    let (envelope, sent) =
        partitioned_detail("non-persistent", serde_json::json!({ "subscriptions": {} })).await;
    let error = envelope.error.expect("refused");
    assert_eq!(
        error.code,
        BrokerErrorCode::NotSupportedHere,
        "{}",
        error.message
    );
    assert!(
        error.message.starts_with(
            "topic \"non-persistent://public/default/orders\" is partitioned and non-persistent:"
        ),
        "{}",
        error.message
    );
    assert!(
        !sent.iter().any(|path| path.contains("/default/orders/")),
        "{sent:?}"
    );
}


/// UAT 2026-11-29: an empty retention / TTL answer (null) is said as not set on the namespace, the broker default.
#[test]
fn an_unset_namespace_policy_says_the_broker_default_applies() {
    let dto = super::parse_namespace_policy(&serde_json::Value::Null, super::NamespacePolicyKind::Retention).unwrap();
    let v = serde_json::to_value(&dto).unwrap();
    assert_eq!(v["set"], serde_json::json!(false), "{v}");
    assert!(v["zh"].as_str().unwrap().contains("没有单独设置"), "{v}");
    let set = serde_json::to_value(super::parse_namespace_policy(&serde_json::json!({ "retentionTimeInMinutes": 60 }), super::NamespacePolicyKind::Retention).unwrap()).unwrap();
    assert_eq!((set["set"].clone(), set.get("zh")), (serde_json::json!(true), None), "{set}");
}
