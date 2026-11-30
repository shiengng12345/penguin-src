//! B0 contract tests. These tests intentionally describe the wire contract,
//! registry boundary, and cache identity before the implementation exists.

use super::observe::{
    canonical_query_profile, classify_request_target, observe_status_for_error,
    validate_registered_request, AdminHttpMethod, AdminOperationId, AdminOperationSafety,
    AdminRequest, ObserveCacheIdentity, ObserveCoverage, ObserveDomain, ObserveFreshness,
    ObserveStatus, ObserveValue, TopicLoadClass, ADMIN_OPERATION_TIMEOUT_MS,
};
use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use crate::broker::ports::{AgeScope, PartitionedStatsMode, TopicRef};
use crate::broker::stats::{BacklogAge, ConsumerTimestamp, SubscriptionType};

fn topic() -> TopicRef {
    TopicRef {
        tenant: "public".to_string(),
        namespace: "default".to_string(),
        topic: "orders".to_string(),
        persistent: true,
    }
}

fn topic_named(tenant: &str, namespace: &str, name: &str, persistent: bool) -> TopicRef {
    TopicRef {
        tenant: tenant.to_string(),
        namespace: namespace.to_string(),
        topic: name.to_string(),
        persistent,
    }
}

fn error(code: BrokerErrorCode) -> BrokerError {
    BrokerError {
        code,
        message: "test error".to_string(),
        retryable: false,
    }
}

#[test]
fn known_zero_round_trips_without_becoming_missing() {
    let value = ObserveValue::known(0_u64, ObserveFreshness::Live, "2026-09-18T00:00:00Z");
    let wire = serde_json::to_value(&value).expect("known zero should serialize");
    assert_eq!(wire["status"], "known");
    assert_eq!(wire["value"], 0);
    assert_eq!(wire["freshness"], "live");

    let decoded = ObserveValue::<u64>::from_wire(wire).expect("known zero should deserialize");
    assert_eq!(decoded.status, ObserveStatus::Known);
    assert_eq!(decoded.value, Some(0));
}

#[test]
fn known_without_value_is_rejected_instead_of_becoming_zero_or_unknown() {
    let missing = serde_json::json!({
        "status": "known",
        "freshness": "live",
        "observedAt": "2026-09-18T00:00:00Z"
    });
    let error =
        ObserveValue::<u64>::from_wire(missing).expect_err("missing value must fail closed");
    assert!(
        error.contains("value"),
        "unexpected validation error: {error}"
    );

    let explicit_null = serde_json::json!({
        "status": "known",
        "value": null,
        "freshness": "live",
        "observedAt": "2026-09-18T00:00:00Z"
    });
    let error = ObserveValue::<u64>::from_wire(explicit_null)
        .expect_err("explicit null must not stand in for a known value");
    assert!(
        error.contains("null"),
        "unexpected validation error: {error}"
    );
}

#[test]
fn explicit_null_optional_fields_are_rejected_instead_of_becoming_omitted() {
    let cases = [
        serde_json::json!({
            "status": "known",
            "value": 1,
            "freshness": "live",
            "observedAt": "2026-09-18T00:00:00Z",
            "reason": null
        }),
        serde_json::json!({
            "status": "known",
            "value": 1,
            "freshness": "live",
            "observedAt": "2026-09-18T00:00:00Z",
            "coverage": null
        }),
        serde_json::json!({
            "status": "known",
            "value": 1,
            "freshness": "skewed",
            "observedAt": "2026-09-18T00:00:00Z",
            "ageMs": null,
            "reason": "clock skew"
        }),
        serde_json::json!({
            "status": "unsupported",
            "reason": "not available",
            "brokerVersion": null
        }),
        serde_json::json!({
            "status": "known",
            "value": 1,
            "freshness": "live",
            "observedAt": "2026-09-18T00:00:00Z",
            "extra": true
        }),
        serde_json::json!({
            "status": "known",
            "value": 1,
            "freshness": "live",
            "observedAt": "2026-09-18T00:00:00Z",
            "coverage": {"covered": 1, "total": 1, "failed": [], "extra": true}
        }),
    ];

    for case in cases {
        ObserveValue::<u64>::from_wire(case)
            .expect_err("explicit null optional fields must fail closed");
    }
}

#[test]
fn not_requested_does_not_use_an_empty_value_as_a_fake_observation() {
    let value = ObserveValue::<u64>::not_requested("operation was not requested");
    let wire = serde_json::to_value(&value).expect("not requested should serialize");
    assert_eq!(wire["status"], "notRequested");
    assert!(wire.get("value").is_none());
    assert!(wire.get("freshness").is_none());
    ObserveValue::<u64>::from_wire(wire).expect("not requested should round-trip");
}

#[test]
fn forbidden_unauthorized_and_known_unsupported_are_distinct() {
    let forbidden = ObserveValue::<u64>::forbidden("HTTP 403");
    let unauthorized = ObserveValue::<u64>::unauthorized("HTTP 401");
    let unsupported = ObserveValue::<u64>::unsupported(
        "operation is not supported by this broker",
        Some("4.2.4".to_string()),
        Some("sdk-1".to_string()),
    );

    assert_eq!(forbidden.status, ObserveStatus::Forbidden);
    assert_eq!(unauthorized.status, ObserveStatus::Unauthorized);
    assert_eq!(unsupported.status, ObserveStatus::Unsupported);
    assert_eq!(unsupported.broker_version.as_deref(), Some("4.2.4"));

    for value in [forbidden, unauthorized, unsupported] {
        let wire = serde_json::to_value(&value).expect("availability should serialize");
        ObserveValue::<u64>::from_wire(wire).expect("availability should round-trip");
    }
}

#[test]
fn partial_coverage_is_explicit_and_keeps_the_known_payload() {
    let value = ObserveValue::partial(
        vec!["partition-0".to_string()],
        ObserveCoverage {
            covered: 1,
            total: 2,
            failed: vec!["partition-1".to_string()],
        },
        ObserveFreshness::Live,
        "2026-09-18T00:00:00Z",
    );
    let wire = serde_json::to_value(&value).expect("partial value should serialize");
    assert_eq!(wire["status"], "known");
    assert_eq!(wire["coverage"]["covered"], 1);
    assert_eq!(wire["coverage"]["total"], 2);
    assert_eq!(wire["coverage"]["failed"][0], "partition-1");
    ObserveValue::<Vec<String>>::from_wire(wire).expect("partial value should round-trip");
}

#[test]
fn partial_coverage_without_coverage_fields_is_rejected() {
    let missing = serde_json::json!({
        "status": "known",
        "value": ["partition-0"],
        "freshness": "live",
        "observedAt": "2026-09-18T00:00:00Z",
        "coverage": {"covered": 1, "total": 2}
    });
    let error =
        ObserveValue::<Vec<String>>::from_wire(missing).expect_err("failed coverage is required");
    assert!(
        error.contains("failed"),
        "unexpected validation error: {error}"
    );
}

#[test]
fn coverage_failed_count_matches_the_uncovered_total() {
    let invalid = serde_json::json!({
        "status": "known",
        "value": ["partition-0", "partition-1"],
        "freshness": "live",
        "observedAt": "2026-09-18T00:00:00Z",
        "coverage": {"covered": 2, "total": 2, "failed": ["unexpected"]}
    });
    let error = ObserveValue::<Vec<String>>::from_wire(invalid)
        .expect_err("coverage must account for every uncovered target");
    assert!(
        error.contains("uncovered"),
        "unexpected validation error: {error}"
    );
}

#[test]
fn coverage_failed_targets_must_be_non_empty_and_unique() {
    for failed in [vec![""], vec!["partition-1", "partition-1"]] {
        let invalid = serde_json::json!({
            "status": "known",
            "value": ["partition-0"],
            "freshness": "live",
            "observedAt": "2026-09-18T00:00:00Z",
            "coverage": {"covered": 0, "total": failed.len(), "failed": failed}
        });
        ObserveValue::<Vec<String>>::from_wire(invalid)
            .expect_err("coverage failed targets must be non-empty and unique");
    }
}

#[test]
fn stale_is_freshness_not_a_second_availability_status() {
    let value = ObserveValue::stale(
        0_u64,
        "2026-09-18T00:00:00Z",
        12_345,
        "auto refresh is paused",
    );
    let wire = serde_json::to_value(&value).expect("stale value should serialize");
    assert_eq!(wire["status"], "known");
    assert_eq!(wire["freshness"], "stale");
    assert_eq!(wire["ageMs"], 12_345);
    ObserveValue::<u64>::from_wire(wire).expect("stale value should round-trip");
}

#[test]
fn stale_without_observation_metadata_is_rejected() {
    let missing = serde_json::json!({
        "status": "known",
        "value": 1,
        "freshness": "stale"
    });
    let error = ObserveValue::<u64>::from_wire(missing).expect_err("stale metadata is required");
    assert!(
        error.contains("observedAt"),
        "unexpected validation error: {error}"
    );
}

#[test]
fn skewed_requires_a_reason_but_does_not_fabricate_an_age() {
    let value = ObserveValue::skewed(
        1_u64,
        "2026-09-18T00:00:00Z",
        "cache timestamp is ahead of the local clock",
    );
    value
        .validate()
        .expect("skewed reason should be sufficient");

    let missing_reason = serde_json::json!({
        "status": "known",
        "value": 1,
        "freshness": "skewed",
        "observedAt": "2026-09-18T00:00:00Z"
    });
    let error = ObserveValue::<u64>::from_wire(missing_reason)
        .expect_err("skewed observations must explain why age is unavailable");
    assert!(
        error.contains("reason"),
        "unexpected validation error: {error}"
    );
}

#[test]
fn broker_errors_keep_401_403_and_404_semantics_separate() {
    assert_eq!(
        observe_status_for_error(&error(BrokerErrorCode::AuthenticationFailed), false),
        ObserveStatus::Unauthorized
    );
    assert_eq!(
        observe_status_for_error(&error(BrokerErrorCode::Forbidden), false),
        ObserveStatus::Forbidden
    );
    assert_eq!(
        observe_status_for_error(&error(BrokerErrorCode::NotFound), false),
        ObserveStatus::Unknown
    );
    assert_eq!(
        observe_status_for_error(&error(BrokerErrorCode::NotFound), true),
        ObserveStatus::Unsupported
    );
    assert_eq!(
        observe_status_for_error(&error(BrokerErrorCode::NotSupportedHere), false),
        ObserveStatus::Unsupported
    );
    assert_ne!(
        observe_status_for_error(&error(BrokerErrorCode::ReadOnlyBlocked), false),
        ObserveStatus::Forbidden,
        "local allowlist refusal is not a broker 403"
    );
    assert_eq!(
        observe_status_for_error(&error(BrokerErrorCode::ReadOnlyBlocked), false),
        ObserveStatus::Unknown,
        "ReadOnlyBlocked is a local policy error, not a broker observation"
    );
}

#[test]
fn shared_observe_fixture_is_accepted_by_the_rust_contract() {
    let fixtures: Vec<serde_json::Value> = serde_json::from_str(include_str!(
        "../../tests/fixtures/broker/observe-values.json"
    ))
    .expect("shared Observe fixture must be valid JSON");
    for fixture in fixtures {
        ObserveValue::<serde_json::Value>::from_wire(fixture)
            .expect("shared Observe fixture must satisfy the Rust contract");
    }
}

#[test]
fn old_sentinel_wire_shapes_remain_unchanged() {
    assert_eq!(
        serde_json::to_value(BacklogAge::NoBacklog).unwrap(),
        serde_json::json!({"state": "noBacklog"})
    );
    assert_eq!(
        serde_json::to_value(ConsumerTimestamp::Never).unwrap(),
        serde_json::json!({"state": "never"})
    );
    assert_eq!(
        serde_json::to_value(SubscriptionType::Unset).unwrap(),
        serde_json::json!({"state": "unset"})
    );
}

#[test]
fn registry_has_unique_read_only_specs_for_existing_and_phase_b_operations() {
    let operations = AdminOperationId::all();
    let ids: Vec<&str> = operations
        .iter()
        .map(|operation| operation.as_str())
        .collect();
    assert!(ids.contains(&"brokerVersion"));
    assert!(ids.contains(&"listClusters"));
    assert!(ids.contains(&"listPersistentTopics"));
    assert!(ids.contains(&"topicStats"));
    assert!(ids.contains(&"topicInternalStats"));
    assert!(ids.contains(&"listNonPersistentTopics"));
    assert!(ids.contains(&"topicPartitions"));
    assert!(ids.contains(&"topicPartitionedStats"));
    assert!(ids.contains(&"latestSchema"));
    assert!(ids.contains(&"schemaVersion"));
    assert!(ids.contains(&"namespaceRetention"));
    assert!(ids.contains(&"namespaceMessageTtl"));
    assert!(ids.contains(&"namespaceBacklogQuotaMap"));
    let unique: std::collections::HashSet<_> = ids.iter().copied().collect();
    assert_eq!(unique.len(), ids.len(), "operation IDs must be unique");
    for operation in operations {
        let spec = operation.spec();
        assert!(spec.path_template.starts_with("/admin/v2/"));
        assert!(!spec.path_template.contains('?'));
        assert!(!spec.path_template.contains('#'));
        assert!(!spec.path_template.contains('\\'));
        assert!(!spec.path_template.contains("//"));
        assert!(spec.timeout_ms > 0);
        assert!(spec.max_response_bytes > 0);
        if operation.load_class() == TopicLoadClass::Write {
            assert_eq!(spec.method, AdminHttpMethod::Put, "{}", spec.id);
            assert_eq!(
                spec.safety,
                AdminOperationSafety::TopicCreateWrite,
                "{}",
                spec.id
            );
        } else {
            assert_eq!(spec.method, AdminHttpMethod::Get, "{}", spec.id);
            assert_eq!(
                spec.safety,
                AdminOperationSafety::ObserveAdminReadOnlyNoReceive,
                "{}",
                spec.id
            );
        }
    }
}

#[test]
fn typed_requests_carry_registry_operation_and_exact_safe_query_profile() {
    let request = AdminRequest::topic_stats(&topic()).expect("topic stats request should build");
    assert_eq!(request.operation(), AdminOperationId::TopicStats);
    assert_eq!(request.method(), AdminHttpMethod::Get);
    assert_eq!(
        request.path_and_query(),
        "/admin/v2/persistent/public/default/orders/stats?getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&excludePublishers=false&excludeConsumers=false"
    );

    let partition_request = AdminRequest::topic_partitions(&topic()).expect("partition request");
    assert_eq!(
        partition_request.path_and_query(),
        "/admin/v2/persistent/public/default/orders/partitions?checkAllowAutoCreation=false"
    );
}

#[test]
fn partitioned_stats_requests_must_declare_aggregate_or_per_partition_mode() {
    let request =
        AdminRequest::topic_partitioned_stats(&topic(), PartitionedStatsMode::PerPartition)
            .expect("partitioned stats request should build");
    assert!(
        request.path_and_query().contains("perPartition="),
        "partitioned-stats must never inherit an implicit Broker default: {}",
        request.path_and_query()
    );
}

#[test]
fn allowlist_rejects_unknown_path_query_non_get_and_traversal() {
    assert!(validate_registered_request(
        AdminOperationId::ListTenants,
        AdminHttpMethod::Get,
        "/admin/v2/not-registered",
        ""
    )
    .is_err());
    for hostile_topic in ["..", "%2e%2e", ".%2E"] {
        let path = format!("/admin/v2/persistent/public/default/{hostile_topic}/stats");
        assert!(
            validate_registered_request(
                AdminOperationId::TopicStats,
                AdminHttpMethod::Get,
                &path,
                "getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false"
            )
            .is_err(),
            "same-length dot traversal must be rejected: {path}"
        );
    }
    for invalid_path in [
        "/admin/v2/PERSISTENT/public/default/orders/stats",
        "/admin/v2/persistent/public/default/orders/stats/",
        "/admin/v2/persistent/public/default/..%2Fadmin/stats",
    ] {
        assert!(
            validate_registered_request(
                AdminOperationId::TopicStats,
                AdminHttpMethod::Get,
                invalid_path,
                "getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false"
            )
            .is_err(),
            "registry must reject path variant: {invalid_path}"
        );
    }
    assert!(validate_registered_request(
        AdminOperationId::ListTenants,
        AdminHttpMethod::Post,
        "/admin/v2/tenants",
        ""
    )
    .is_err());
    assert!(validate_registered_request(
        AdminOperationId::TopicStats,
        AdminHttpMethod::Get,
        "/admin/v2/persistent/public/default/orders/stats",
        "unknown=true"
    )
    .is_err());
    assert!(validate_registered_request(
        AdminOperationId::TopicStats,
        AdminHttpMethod::Get,
        "/admin/v2/persistent/public/default/../admin/stats",
        "getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false"
    )
    .is_err());

    let encoded = AdminRequest::topic_stats(&TopicRef {
        topic: "../../admin".to_string(),
        ..topic()
    })
    .expect("typed path builder must encode hostile topic data");
    assert!(!encoded.path().contains("/../"));
    assert!(!encoded.path().contains("/./"));
}

#[test]
fn cache_identity_contains_all_environment_and_operation_dimensions() {
    let request = AdminRequest::topic_stats(&topic()).expect("topic stats request");
    let first = ObserveCacheIdentity::for_request(
        "connection-a",
        "cluster-a",
        "public",
        "default",
        Some("orders"),
        ObserveDomain::Persistent,
        &request,
    )
    .expect("matching cache identity should build");
    let second = ObserveCacheIdentity::for_request(
        "connection-b",
        "cluster-b",
        "public",
        "default",
        Some("orders"),
        ObserveDomain::Persistent,
        &request,
    )
    .expect("matching cache identity should build");
    assert_ne!(first.canonical_key(), second.canonical_key());
    for required in [
        "connection-a",
        "cluster-a",
        "public",
        "default",
        "orders",
        "persistent",
        "topicStats",
        "getPreciseBacklog%3Dfalse",
        "path=%2Fadmin%2Fv2%2Fpersistent%2Fpublic%2Fdefault%2Forders%2Fstats",
    ] {
        assert!(
            first.canonical_key().contains(required),
            "missing {required}"
        );
    }

    assert_eq!(
        canonical_query_profile(&[("b", "2"), ("a", "1")]),
        canonical_query_profile(&[("a", "1"), ("b", "2")])
    );
}

#[test]
fn cache_identity_changes_when_one_dimension_changes() {
    let base_topic = topic();
    let request = AdminRequest::topic_stats(&base_topic).expect("topic stats request");
    let base = ObserveCacheIdentity::for_request(
        "connection-a",
        "cluster-a",
        "public",
        "default",
        Some("orders"),
        ObserveDomain::Persistent,
        &request,
    )
    .expect("matching cache identity should build");
    let tenant_variant = topic_named("other", "default", "orders", true);
    let namespace_variant = topic_named("public", "other", "orders", true);
    let topic_variant = topic_named("public", "default", "other", true);
    let non_persistent_variant = topic_named("public", "default", "orders", false);
    let list_clusters = AdminRequest::list_clusters().expect("list clusters request");
    let variants = vec![
        ObserveCacheIdentity::for_request(
            "connection-b",
            "cluster-a",
            "public",
            "default",
            Some("orders"),
            ObserveDomain::Persistent,
            &request,
        ),
        ObserveCacheIdentity::for_request(
            "connection-a",
            "cluster-b",
            "public",
            "default",
            Some("orders"),
            ObserveDomain::Persistent,
            &request,
        ),
        ObserveCacheIdentity::for_request(
            "connection-a",
            "cluster-a",
            "other",
            "default",
            Some("orders"),
            ObserveDomain::Persistent,
            &AdminRequest::topic_stats(&tenant_variant).expect("tenant request"),
        ),
        ObserveCacheIdentity::for_request(
            "connection-a",
            "cluster-a",
            "public",
            "other",
            Some("orders"),
            ObserveDomain::Persistent,
            &AdminRequest::topic_stats(&namespace_variant).expect("namespace request"),
        ),
        ObserveCacheIdentity::for_request(
            "connection-a",
            "cluster-a",
            "public",
            "default",
            Some("other"),
            ObserveDomain::Persistent,
            &AdminRequest::topic_stats(&topic_variant).expect("topic request"),
        ),
        ObserveCacheIdentity::for_request(
            "connection-a",
            "cluster-a",
            "public",
            "default",
            Some("orders"),
            ObserveDomain::NonPersistent,
            &AdminRequest::topic_stats(&non_persistent_variant).expect("non-persistent request"),
        ),
        ObserveCacheIdentity::for_request(
            "connection-a",
            "cluster-a",
            "",
            "",
            None,
            ObserveDomain::Broker,
            &list_clusters,
        ),
    ];
    for variant in variants {
        assert_ne!(
            base.canonical_key(),
            variant
                .expect("matching cache identity should build")
                .canonical_key()
        );
    }
}

#[test]
fn cache_identity_rejects_dimensions_that_do_not_match_the_request_path() {
    let request = AdminRequest::topic_stats(&topic()).expect("topic stats request");
    let error = ObserveCacheIdentity::for_request(
        "connection-a",
        "cluster-a",
        "public",
        "default",
        Some("orders"),
        ObserveDomain::NonPersistent,
        &request,
    )
    .expect_err("cache identity must not be able to relabel a persistent request");
    assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked);
}

#[test]
fn cache_identity_rejects_empty_connection_or_environment_fingerprint() {
    let request = AdminRequest::topic_stats(&topic()).expect("topic stats request");
    for (connection_id, environment_fingerprint) in [("", "cluster-a"), ("connection-a", "")] {
        let error = ObserveCacheIdentity::for_request(
            connection_id,
            environment_fingerprint,
            "public",
            "default",
            Some("orders"),
            ObserveDomain::Persistent,
            &request,
        )
        .expect_err("cache identity must not allow an empty isolation dimension");
        assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked);
    }
}

#[test]
fn cache_identity_rejects_a_request_with_the_wrong_operation_suffix() {
    let request = AdminRequest::topic_stats(&topic())
        .expect("topic stats request")
        .with_path_for_test("/admin/v2/persistent/public/default/orders/internalStats".to_string());
    let error = ObserveCacheIdentity::for_request(
        "connection-a",
        "cluster-a",
        "public",
        "default",
        Some("orders"),
        ObserveDomain::Persistent,
        &request,
    )
    .expect_err("cache identity must validate the operation suffix");
    assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked);
}

#[test]
fn cache_identity_rejects_a_non_persistent_label_for_persistent_partition_metadata() {
    let request = AdminRequest::topic_partitions(&topic()).expect("partition request");
    let error = ObserveCacheIdentity::for_request(
        "connection-a",
        "cluster-a",
        "public",
        "default",
        Some("orders"),
        ObserveDomain::NonPersistent,
        &request,
    )
    .expect_err("persistent partition metadata must not be relabeled non-persistent");
    assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked);
}

#[test]
fn schema_version_cache_identity_includes_the_request_path_version() {
    let topic = topic();
    let first_request = AdminRequest::schema_version(&topic, 1).expect("schema version request");
    let second_request = AdminRequest::schema_version(&topic, 2).expect("schema version request");
    let first = ObserveCacheIdentity::for_request(
        "connection-a",
        "cluster-a",
        "public",
        "default",
        Some("orders"),
        ObserveDomain::Persistent,
        &first_request,
    )
    .expect("first schema cache identity");
    let second = ObserveCacheIdentity::for_request(
        "connection-a",
        "cluster-a",
        "public",
        "default",
        Some("orders"),
        ObserveDomain::Persistent,
        &second_request,
    )
    .expect("second schema cache identity");
    assert_ne!(first.canonical_key(), second.canonical_key());
}

#[test]
fn configured_admin_timeout_cannot_exceed_the_registered_operation_budget() {
    assert_eq!(super::observe::effective_admin_timeout_ms(0), 1);
    assert_eq!(super::observe::effective_admin_timeout_ms(1_000), 1_000);
    assert_eq!(
        super::observe::effective_admin_timeout_ms(ADMIN_OPERATION_TIMEOUT_MS),
        ADMIN_OPERATION_TIMEOUT_MS
    );
    assert_eq!(
        super::observe::effective_admin_timeout_ms(60_000),
        ADMIN_OPERATION_TIMEOUT_MS
    );
}

#[test]
fn registry_matches_the_checked_in_operation_fixture() {
    let fixture: Vec<serde_json::Value> = serde_json::from_str(include_str!(
        "../../tests/fixtures/broker/admin-operation-registry.json"
    ))
    .expect("registry fixture is JSON");
    let actual: Vec<serde_json::Value> = AdminOperationId::all()
        .iter()
        .map(|operation| {
            let spec = operation.spec();
            serde_json::json!({
                "id": spec.id,
                "method": spec.method.as_str(),
                "pathTemplate": spec.path_template,
                "loadClass": operation.load_class().as_str(),
            })
        })
        .collect();
    assert_eq!(
        actual, fixture,
        "update the fixture and the TS ids together"
    );
}

#[test]
fn phase1_reads_build_exact_get_requests() {
    assert_eq!(
        AdminRequest::broker_stats_topics()
            .unwrap()
            .path_and_query(),
        "/admin/v2/broker-stats/topics"
    );
    assert_eq!(
        AdminRequest::broker_runtime_configuration()
            .unwrap()
            .path_and_query(),
        "/admin/v2/brokers/configuration/runtime"
    );
    assert_eq!(
        AdminRequest::namespace_inactive_topic_policies("public", "p 1")
            .unwrap()
            .path_and_query(),
        "/admin/v2/namespaces/public/p%201/inactiveTopicPolicies"
    );
    assert_eq!(
        AdminRequest::topic_inactive_topic_policies_applied(&topic())
            .unwrap()
            .path_and_query(),
        "/admin/v2/persistent/public/default/orders/inactiveTopicPolicies?applied=true"
    );
    let non_persistent = topic_named("public", "default", "np", false);
    assert_eq!(
        AdminRequest::topic_inactive_topic_policies_applied(&non_persistent)
            .unwrap()
            .path_and_query(),
        "/admin/v2/non-persistent/public/default/np/inactiveTopicPolicies?applied=true"
    );
}

#[test]
fn applied_policy_query_cannot_be_dropped_or_changed() {
    let path = "/admin/v2/persistent/public/default/orders/inactiveTopicPolicies";
    for query in [
        "",
        "applied=false",
        "applied=true&applied=true",
        "applied=true&isGlobal=true",
    ] {
        assert!(
            validate_registered_request(
                AdminOperationId::TopicInactiveTopicPoliciesApplied,
                AdminHttpMethod::Get,
                path,
                query
            )
            .is_err(),
            "query {query:?} must be rejected"
        );
    }
}

#[test]
fn classify_request_target_recognises_every_typed_request() {
    let samples = [
        AdminRequest::broker_version().unwrap(),
        AdminRequest::list_persistent_topics("public", "default").unwrap(),
        AdminRequest::list_persistent_partitioned_topics("public", "default").unwrap(),
        AdminRequest::list_non_persistent_topics("public", "default").unwrap(),
        AdminRequest::list_non_persistent_partitioned_topics("public", "default").unwrap(),
        AdminRequest::topic_stats(&topic()).unwrap(),
        AdminRequest::topic_internal_stats(&topic()).unwrap(),
        AdminRequest::broker_stats_topics().unwrap(),
        AdminRequest::broker_runtime_configuration().unwrap(),
        AdminRequest::namespace_inactive_topic_policies("public", "default").unwrap(),
        AdminRequest::topic_inactive_topic_policies_applied(&topic()).unwrap(),
    ];
    for request in samples {
        assert_eq!(
            classify_request_target("GET", &request.path_and_query()),
            Some(request.operation()),
            "{}",
            request.path_and_query()
        );
    }
    assert_eq!(
        classify_request_target(
            "GET",
            "/admin/v2/persistent/public/default/orders/subscription/s/position/1"
        ),
        None
    );
    assert_eq!(classify_request_target("DELETE", "/admin/v2/tenants"), None);
}

#[test]
fn only_list_snapshot_and_namespace_reads_are_non_loading() {
    let non_loading: Vec<&str> = AdminOperationId::all()
        .iter()
        .filter(|operation| operation.load_class() == TopicLoadClass::NonLoading)
        .map(|operation| operation.as_str())
        .collect();
    for id in &non_loading {
        assert!(
            !id.starts_with("topic") && !id.contains("Schema") && *id != "schemaVersion",
            "{id} is a per-topic read and must be classified loading"
        );
    }
    assert_eq!(
        AdminOperationId::TopicInactiveTopicPoliciesApplied.load_class(),
        TopicLoadClass::Loading
    );
}

#[test]
fn a_non_persistent_partitioned_aggregate_uses_its_own_domain_path() {
    let topic = TopicRef {
        tenant: "public".into(),
        namespace: "default".into(),
        topic: "live".into(),
        persistent: false,
    };
    let request =
        AdminRequest::topic_partitioned_stats_aggregate_scoped(&topic, AgeScope::Measured).unwrap();
    assert_eq!(
        request.path_and_query(),
        "/admin/v2/non-persistent/public/default/live/partitioned-stats?perPartition=false&getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&excludePublishers=false&excludeConsumers=false"
    );
    assert_eq!(
        AdminOperationId::TopicPartitionedStats.spec().path_template,
        "/admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitioned-stats"
    );
}

#[test]
fn the_shipped_topic_stats_scope_requests_the_backlog_age_and_the_fallback_does_not() {
    let measured = AdminRequest::topic_stats_scoped(&topic(), AgeScope::Measured).unwrap();
    assert_eq!(
        measured.path_and_query(),
        "/admin/v2/persistent/public/default/orders/stats?getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&excludePublishers=false&excludeConsumers=false"
    );
    assert_eq!(AdminRequest::topic_stats(&topic()).unwrap(), measured);
    let fallback = AdminRequest::topic_stats_scoped(&topic(), AgeScope::NotMeasured).unwrap();
    assert!(fallback
        .path_and_query()
        .contains("getEarliestTimeInBacklog=false"));
    let aggregate =
        AdminRequest::topic_partitioned_stats_aggregate_scoped(&topic(), AgeScope::Measured)
            .unwrap();
    assert_eq!(
        aggregate.path_and_query(),
        "/admin/v2/persistent/public/default/orders/partitioned-stats?perPartition=false&getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&excludePublishers=false&excludeConsumers=false"
    );
    let aggregate_fallback =
        AdminRequest::topic_partitioned_stats_aggregate_scoped(&topic(), AgeScope::NotMeasured)
            .unwrap();
    assert!(aggregate_fallback
        .path_and_query()
        .contains("getEarliestTimeInBacklog=false"));
}

/// Invariant 7 (exactly one write verb: create topic) and Invariant 8 (no
/// subscription peek route) over the full allowlist.
#[test]
fn the_allowlist_has_exactly_one_write_verb_and_no_peek_route() {
    let writes: Vec<&str> = AdminOperationId::all()
        .iter()
        .filter(|op| op.spec().method != AdminHttpMethod::Get)
        .map(|op| op.as_str())
        .collect();
    assert_eq!(
        writes,
        ["createNonPartitionedTopic", "createPartitionedTopic"]
    );
    let verbs: std::collections::HashSet<AdminHttpMethod> = AdminOperationId::all()
        .iter()
        .map(|op| op.spec().method)
        .collect();
    assert_eq!(
        verbs,
        [AdminHttpMethod::Get, AdminHttpMethod::Put]
            .into_iter()
            .collect()
    );
    for op in AdminOperationId::all() {
        let template = op.spec().path_template;
        assert!(
            !template.contains("/subscription/"),
            "{template} names a subscription"
        );
        assert!(
            !template.contains("/position/"),
            "{template} is a peek route"
        );
        assert!(
            !template.contains("/unload"),
            "{template} is a write disguised as a read"
        );
    }
}

#[test]
fn create_requests_build_exact_put_paths_and_reject_get() {
    let plain = AdminRequest::create_non_partitioned_topic(&topic()).unwrap();
    assert_eq!(plain.method(), AdminHttpMethod::Put);
    assert_eq!(
        plain.path_and_query(),
        "/admin/v2/persistent/public/default/orders"
    );
    let parted =
        AdminRequest::create_partitioned_topic(&topic_named("public", "default", "np", false))
            .unwrap();
    assert_eq!(
        parted.path_and_query(),
        "/admin/v2/non-persistent/public/default/np/partitions"
    );
    assert!(validate_registered_request(
        AdminOperationId::CreateNonPartitionedTopic,
        AdminHttpMethod::Get,
        "/admin/v2/persistent/public/default/orders",
        ""
    )
    .is_err());
    assert_eq!(
        classify_request_target("PUT", "/admin/v2/persistent/public/default/orders"),
        Some(AdminOperationId::CreateNonPartitionedTopic)
    );
    assert_eq!(
        classify_request_target(
            "PUT",
            "/admin/v2/persistent/public/default/orders/partitions"
        ),
        Some(AdminOperationId::CreatePartitionedTopic)
    );
    assert_eq!(
        classify_request_target("DELETE", "/admin/v2/persistent/public/default/orders"),
        None
    );
}

#[test]
fn message_reads_build_exact_gets_and_the_examine_query_is_held_to_its_one_form() {
    let examine = AdminRequest::topic_examine_message(&topic(), false, 3).unwrap();
    assert_eq!(
        examine.path_and_query(),
        "/admin/v2/persistent/public/default/orders/examinemessage?initialPosition=earliest&messagePosition=3"
    );
    assert_eq!(
        AdminRequest::topic_examine_message(&topic(), true, 1).unwrap().path_and_query(),
        "/admin/v2/persistent/public/default/orders/examinemessage?initialPosition=latest&messagePosition=1"
    );
    let entry = AdminRequest::topic_ledger_entry(&topic(), 118, 7).unwrap();
    assert_eq!(
        entry.path_and_query(),
        "/admin/v2/persistent/public/default/orders/ledger/118/entry/7"
    );
    for request in [&examine, &entry] {
        assert_eq!(
            classify_request_target("GET", &request.path_and_query()),
            Some(request.operation())
        );
        assert_eq!(request.operation().load_class(), TopicLoadClass::Loading);
    }
    let path = "/admin/v2/persistent/public/default/orders/examinemessage";
    for query in [
        "",
        "initialPosition=earliest",
        "initialPosition=middle&messagePosition=1",
        "initialPosition=earliest&messagePosition=0",
        "initialPosition=earliest&messagePosition=01",
        "initialPosition=earliest&messagePosition=100001",
        "messagePosition=1&initialPosition=earliest",
        "initialPosition=earliest&messagePosition=1&x=1",
    ] {
        assert!(
            validate_registered_request(
                AdminOperationId::TopicExamineMessage,
                AdminHttpMethod::Get,
                path,
                query
            )
            .is_err(),
            "query {query:?} must be rejected"
        );
    }
    assert!(AdminRequest::topic_examine_message(
        &topic_named("public", "default", "np", false),
        false,
        1
    )
    .is_err());
    assert_eq!(
        classify_request_target(
            "GET",
            "/admin/v2/persistent/public/default/orders/ledger/x/entry/7"
        ),
        None
    );
}
