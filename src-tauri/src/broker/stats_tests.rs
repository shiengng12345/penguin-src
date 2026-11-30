//! Tests for `broker::stats`, split into their own file (via `#[path]`) so
//! `stats.rs` stays under the module size cap. Included as `mod tests;` from
//! `stats.rs`, so everything below is that module's body directly — no
//! `mod tests { ... }` wrapper here.
//!
//! Tests for the three sentinel-carrying enums (`BacklogAge`,
//! `ConsumerTimestamp`, `SubscriptionType`) and their normalisers live
//! next to those types instead, in `stats_sentinels_tests.rs`.

use super::*;

fn real_fixture() -> serde_json::Value {
    let raw = include_str!("../../tests/fixtures/broker/topic-stats.json");
    serde_json::from_str(raw).expect("fixture is valid JSON")
}

#[test]
fn parses_the_real_captured_stats() {
    let stats = parse_topic_stats(&real_fixture()).expect("parses");
    // fpms_topup carries exactly these two subscriptions on the user's broker.
    let names: Vec<_> = stats
        .subscriptions
        .iter()
        .map(|s| s.name.as_str())
        .collect();
    assert!(
        names.contains(&"rg_deposit_accumulate_LOCAL"),
        "got {names:?}"
    );
    assert!(
        names.contains(&"anti_addiction_deposit_limit_fpmsnt"),
        "got {names:?}"
    );
}

#[test]
fn an_unknown_field_does_not_break_the_parse() {
    // A future Pulsar version will add fields. Mapping only what we use
    // means that is a non-event; strict mapping would blank the screen.
    let mut raw = real_fixture();
    raw["someFieldFromAFutureVersion"] = serde_json::json!({"nested": [1, 2, 3]});
    assert!(parse_topic_stats(&raw).is_ok());
}

#[test]
fn a_wrong_type_is_an_error_not_a_silent_zero() {
    // If msgBacklog arrives as a string, reporting 0 would tell an
    // operator the queue is drained when we simply could not read it.
    let mut raw = real_fixture();
    raw["subscriptions"]["rg_deposit_accumulate_LOCAL"]["msgBacklog"] =
        serde_json::json!("not a number");
    let err = parse_topic_stats(&raw).expect_err("must not coerce to zero");
    assert_eq!(
        err.code,
        crate::broker::envelope::BrokerErrorCode::MalformedResponse
    );
    // The message must name the offending field, not just report "some
    // field somewhere was the wrong type" — with subscriptions keyed by
    // name and a nested consumers array, a path-less message tells a
    // diagnosing engineer nothing about where to look.
    assert!(
        err.message
            .contains("subscriptions.rg_deposit_accumulate_LOCAL.msgBacklog"),
        "message did not name the offending path: {}",
        err.message
    );
}

#[test]
fn a_subscription_with_no_consumers_parses_with_an_empty_list() {
    // This is the shape that matters most for the anomaly panel: backlog
    // present, nobody consuming. An *explicit* empty array is Pulsar's own
    // confirmed fact, so it must parse to `Some(vec![])`, not `None` —
    // `None` is reserved for the key being absent entirely (see the test
    // immediately below, added in fix round 2).
    let mut raw = real_fixture();
    raw["subscriptions"]["rg_deposit_accumulate_LOCAL"]["consumers"] = serde_json::json!([]);
    let stats = parse_topic_stats(&raw).expect("parses");
    let sub = stats
        .subscriptions
        .iter()
        .find(|s| s.name == "rg_deposit_accumulate_LOCAL")
        .expect("subscription present");
    assert_eq!(sub.consumers, Some(vec![]));
}

/// Fix round 2: the last remaining path where an unknown could become a
/// confident claim. An earlier version of this module used
/// `#[serde(default)]` on `consumers`, so an omitted key and an explicit
/// `[]` parsed identically to an empty `Vec` — meaning `derive_anomalies`
/// would read a Pulsar payload that simply never sent `consumers` as
/// "confirmed nobody attached" and raise `BacklogWithNoConsumer` from data
/// that was never actually observed. Omitting the key entirely must parse
/// to `None`, distinguishable from the confirmed-empty case above.
#[test]
fn a_subscription_with_the_consumers_key_omitted_parses_to_none_not_an_empty_list() {
    let mut raw = real_fixture();
    raw["subscriptions"]["rg_deposit_accumulate_LOCAL"]
        .as_object_mut()
        .unwrap()
        .remove("consumers");
    let stats = parse_topic_stats(&raw).expect("parses");
    let sub = stats
        .subscriptions
        .iter()
        .find(|s| s.name == "rg_deposit_accumulate_LOCAL")
        .expect("subscription present");
    assert_eq!(sub.consumers, None);
}

#[test]
fn blocked_on_unacked_is_carried_through_verbatim() {
    // The single most diagnostic consumer field — it says the broker
    // itself stopped delivering. It must never be inferred or defaulted.
    let mut raw = real_fixture();
    raw["subscriptions"]["rg_deposit_accumulate_LOCAL"]["consumers"] = serde_json::json!([{
        "consumerName": "probe",
        "blockedConsumerOnUnackedMsgs": true
    }]);
    let stats = parse_topic_stats(&raw).expect("parses");
    let sub = stats
        .subscriptions
        .iter()
        .find(|s| s.name == "rg_deposit_accumulate_LOCAL")
        .unwrap();
    assert_eq!(
        sub.consumers.as_ref().unwrap()[0].blocked_on_unacked_msgs,
        Some(true)
    );
}

/// Strengthens the inherited test above: that test only proves an
/// explicit `true` survives untouched, which would pass just as well if
/// the field were a plain `bool` default. This proves the other half of
/// "must never be inferred or defaulted" — when the field is absent
/// entirely, the result must be `None`, not `Some(false)`. A consumer we
/// have no data on must never read as "confirmed not blocked".
#[test]
fn blocked_on_unacked_is_none_when_absent_not_defaulted_to_false() {
    let mut raw = real_fixture();
    raw["subscriptions"]["rg_deposit_accumulate_LOCAL"]["consumers"] =
        serde_json::json!([{ "consumerName": "probe" }]);
    let stats = parse_topic_stats(&raw).expect("parses");
    let sub = stats
        .subscriptions
        .iter()
        .find(|s| s.name == "rg_deposit_accumulate_LOCAL")
        .unwrap();
    assert_eq!(
        sub.consumers.as_ref().unwrap()[0].blocked_on_unacked_msgs,
        None
    );
}

/// `msgRateOut` is the delivery signal Task 7's anomaly derivation reads
/// to decide whether a subscription with a backlog has anyone actually
/// consuming, and it is the number an operator looks at first. If a
/// future Pulsar release renames it, defaulting the absence to `0.0`
/// would make that look identical to a real, live "nothing being
/// delivered right now" — sending someone chasing an outage that does
/// not exist. Absence must stay distinguishable as `None`.
#[test]
fn an_absent_rate_is_unknown_not_zero_because_zero_reads_as_a_dead_consumer() {
    let mut raw = real_fixture();
    raw.as_object_mut().unwrap().remove("msgRateOut");
    raw.as_object_mut().unwrap().remove("msgRateIn");
    raw.as_object_mut().unwrap().remove("msgThroughputOut");
    raw.as_object_mut().unwrap().remove("msgThroughputIn");
    raw["subscriptions"]["rg_deposit_accumulate_LOCAL"]
        .as_object_mut()
        .unwrap()
        .remove("msgRateOut");
    raw["subscriptions"]["rg_deposit_accumulate_LOCAL"]["consumers"] =
        serde_json::json!([{ "consumerName": "probe" }]);

    let stats = parse_topic_stats(&raw).expect("parses");
    assert_eq!(stats.msg_rate_in, None);
    assert_eq!(stats.msg_rate_out, None);
    assert_eq!(stats.msg_throughput_in, None);
    assert_eq!(stats.msg_throughput_out, None);
    let sub = stats
        .subscriptions
        .iter()
        .find(|s| s.name == "rg_deposit_accumulate_LOCAL")
        .unwrap();
    assert_eq!(sub.msg_rate_out, None);
    assert_eq!(sub.consumers.as_ref().unwrap()[0].msg_rate_out, None);
}

/// Both subscriptions in the real fixture have `consumers: []`, and
/// every synthetic consumer payload elsewhere in this file supplies
/// only mapped fields — so nothing else in this suite would catch
/// `#[serde(deny_unknown_fields)]` being added to `RawConsumerStats`. A
/// consumer object is the most likely place for a future Pulsar version
/// to add a field (it is the most nested, most frequently-changed shape
/// in the payload), so this proves tolerance there specifically, not
/// just at the topic level.
#[test]
fn an_unknown_field_inside_a_consumer_does_not_break_the_parse() {
    let mut raw = real_fixture();
    raw["subscriptions"]["rg_deposit_accumulate_LOCAL"]["consumers"] = serde_json::json!([{
        "consumerName": "probe",
        "unackedMessages": 7,
        "aFieldNoPulsarVersionHasEverSent": {"nested": true}
    }]);
    let stats = parse_topic_stats(&raw).expect("parses despite the unknown consumer field");
    let sub = stats
        .subscriptions
        .iter()
        .find(|s| s.name == "rg_deposit_accumulate_LOCAL")
        .unwrap();
    assert_eq!(
        sub.consumers.as_ref().unwrap()[0].consumer_name.as_deref(),
        Some("probe")
    );
    assert_eq!(sub.consumers.as_ref().unwrap()[0].unacked_messages, Some(7));
}

/// `packages/broker-contracts/src/topic-detail.ts`'s `StatsRequestScope`
/// mirrors this field-for-field; a rename on either side breaks the other
/// silently, so pin the wire shape here — following `BacklogAge`'s
/// precedent above, but unlike `BacklogAge` this is a plain object (three
/// bools), never an internally-tagged enum: there is no sentinel value to
/// carry, only "did this call ask or not".
#[test]
fn stats_request_scope_serialises_to_the_pinned_wire_shape() {
    // Fix round 1: spec §12.3 lists five parameters, not three —
    // `excludePublishers`/`excludeConsumers` were missing from the original
    // task brief's paraphrase. Both are pinned here alongside the original
    // three. Phase 1 (spec §6.1, Phase 0 V4b) deliberately asks for the
    // backlog age; the other four stay `false` (full instance detail).
    assert_eq!(
        serde_json::to_value(TOPIC_STATS_REQUEST_SCOPE).unwrap(),
        serde_json::json!({
            "preciseBacklog": false,
            "subscriptionBacklogSize": false,
            "earliestTimeInBacklog": true,
            "excludePublishers": false,
            "excludeConsumers": false,
        })
    );
}

/// Every `TopicStats` `parse_topic_stats` produces is stamped with the
/// fixed scope this codebase actually requested — never a per-call
/// default, and never left for a caller to guess at. This is what lets the
/// UI trust `stats.statsRequestScope` as a true account of what was asked,
/// not just what this parser assumes.
#[test]
fn parsed_stats_carry_the_actual_request_scope() {
    let stats = parse_topic_stats(&real_fixture()).expect("parses");
    assert_eq!(stats.stats_request_scope, TOPIC_STATS_REQUEST_SCOPE);
    assert!(!stats.stats_request_scope.precise_backlog);
    assert!(!stats.stats_request_scope.subscription_backlog_size);
    assert!(stats.stats_request_scope.earliest_time_in_backlog);
}

/// `TOPIC_STATS_REQUEST_SCOPE` is pinned against the checked-in fixture
/// `tests/fixtures/broker/shipped-stats-request-scope.json`: a change to the
/// shipped scope must be a deliberate fixture edit, never a silent drift.
#[test]
fn topic_stats_request_scope_matches_the_shipped_scope_fixture_the_ts_side_reads() {
    let raw = include_str!("../../tests/fixtures/broker/shipped-stats-request-scope.json");
    let fixture: serde_json::Value = serde_json::from_str(raw).expect("fixture is valid JSON");
    assert_eq!(
        serde_json::to_value(TOPIC_STATS_REQUEST_SCOPE).unwrap(),
        fixture
    );
}

/// Task 3: a `u64` counter above JS's safe-integer ceiling (2^53 - 1 =
/// 9,007,199,254,740,991) must cross the wire as a *quoted decimal string*,
/// never a bare JSON number — a bare number round-trips exactly inside
/// serde/Rust (u64 <-> u64), but silently rounds the instant the webview's
/// `JSON.parse` reads it as an IEEE-754 double. Asserting on the Rust value
/// alone (`stats.msg_in_counter == Some(u64::MAX)`) would not catch that: the
/// loss happens in JavaScript, not serde, so the test must inspect the
/// *serialised JSON text* itself. This must be red before the `serialize_with`
/// change lands — see the report for the failing output.
#[test]
fn msg_in_counter_above_2_pow_53_survives_the_wire_as_a_quoted_decimal_string() {
    let mut raw = real_fixture();
    raw["msgInCounter"] = serde_json::json!(u64::MAX);
    raw["storageSize"] = serde_json::json!(u64::MAX);
    raw["backlogSize"] = serde_json::json!(u64::MAX);
    let stats = parse_topic_stats(&raw).expect("parses");

    // Sanity check: the value survives the Rust-side parse exactly. This
    // alone is not the property under test — see the doc comment above.
    assert_eq!(stats.msg_in_counter, Some(u64::MAX));
    assert_eq!(stats.storage_size, Some(u64::MAX));
    assert_eq!(stats.backlog_size, Some(u64::MAX));

    let json = serde_json::to_string(&stats).expect("serializes");
    assert!(
        json.contains("\"msgInCounter\":\"18446744073709551615\""),
        "msgInCounter must serialise as a quoted decimal string, got: {json}"
    );
    assert!(
        json.contains("\"storageSize\":\"18446744073709551615\""),
        "storageSize must serialise as a quoted decimal string, got: {json}"
    );
    assert!(
        json.contains("\"backlogSize\":\"18446744073709551615\""),
        "backlogSize must serialise as a quoted decimal string, got: {json}"
    );
    // And never as a bare number under the same key — the specific failure
    // mode this test exists to catch.
    assert!(!json.contains("\"msgInCounter\":18446744073709551615"));
    assert!(!json.contains("\"storageSize\":18446744073709551615"));
    assert!(!json.contains("\"backlogSize\":18446744073709551615"));
}

/// A withheld counter must stay distinguishable from a present one: `None`
/// serialises as JSON `null`, never as a quoted string (which would read as
/// a real, if odd, value) and never as a bare `0` (which would read as a
/// measured queue).
#[test]
fn a_missing_u64_counter_serialises_as_null_not_a_string_or_zero() {
    let mut raw = real_fixture();
    raw.as_object_mut().unwrap().remove("msgInCounter");
    raw.as_object_mut().unwrap().remove("storageSize");
    raw.as_object_mut().unwrap().remove("backlogSize");
    let stats = parse_topic_stats(&raw).expect("still parses");
    assert_eq!(stats.msg_in_counter, None);

    let json = serde_json::to_string(&stats).expect("serializes");
    assert!(json.contains("\"msgInCounter\":null"), "got: {json}");
    assert!(json.contains("\"storageSize\":null"), "got: {json}");
    assert!(json.contains("\"backlogSize\":null"), "got: {json}");
}

#[test]
fn a_large_future_json_field_does_not_break_stats_parsing() {
    // Pulsar can add fields without notice. Keep a reasonably large fixture
    // in this contract test so the parser is exercised against a realistic
    // response envelope, not only tiny hand-written JSON values. This proves
    // tolerance and bounded failure behaviour; it is not a claim about live
    // Broker memory limits.
    let mut raw = real_fixture();
    raw["futureLargeField"] = serde_json::Value::String("x".repeat(256 * 1024));
    let encoded = serde_json::to_vec(&raw).expect("large fixture serialises");
    assert!(encoded.len() > 256 * 1024);
    let decoded: serde_json::Value = serde_json::from_slice(&encoded).expect("fixture parses");
    assert!(parse_topic_stats(&decoded).is_ok());
}

#[test]
fn publishers_are_preserved_and_missing_publishers_are_not_rendered_as_empty() {
    // This is a local `synthetic-unverified` fixture. It pins the B1 parser
    // contract only; it is not a claim about any target Broker version.
    let raw: serde_json::Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/broker/observe-b1/topic-stats-publishers-synthetic-unverified.json"
    ))
    .expect("synthetic-unverified publishers fixture is valid JSON");
    let stats = parse_topic_stats(&raw).expect("publisher fixture parses");
    let wire = serde_json::to_value(&stats).expect("stats serialise");
    assert_eq!(wire["publishers"][0]["producerName"], "producer-a");
    assert_eq!(wire["publishers"][0]["msgRateIn"], 1.25);

    let mut missing = raw;
    missing
        .as_object_mut()
        .expect("fixture root is an object")
        .remove("publishers");
    let missing_stats = parse_topic_stats(&missing).expect("missing publishers stays parseable");
    let missing_wire = serde_json::to_value(&missing_stats).expect("stats serialise");
    assert!(
        missing_wire["publishers"].is_null(),
        "missing publishers must stay unknown, not become an empty array: {missing_wire}"
    );
}

#[test]
fn topic_detail_fields_and_publisher_identity_are_preserved_without_defaults() {
    let raw = serde_json::json!({
        "averageMsgSize": 102.4,
        "msgOutCounter": 9007199254740993_u64,
        "ownerBroker": "broker-a",
        "publishers": [{
            "producerId": 42,
            "producerName": "producer-a",
            "accessMode": "Shared",
            "address": "pulsar://producer.example:6650",
            "connectedSince": "2026-09-18T00:00:00Z",
            "clientVersion": "synthetic",
            "msgRateIn": 1.25,
            "msgThroughputIn": 128.0,
            "averageMsgSize": 102.4,
            "metadata": {"region": "synthetic"}
        }],
        "subscriptions": {}
    });
    let stats = parse_topic_stats(&raw).expect("detail fields should parse");
    assert_eq!(stats.average_msg_size, Some(102.4));
    assert_eq!(stats.msg_out_counter, Some(9_007_199_254_740_993));
    assert_eq!(stats.owner_broker.as_deref(), Some("broker-a"));
    let publisher = &stats.publishers.as_ref().expect("publisher list")[0];
    assert_eq!(publisher.producer_id, Some(serde_json::json!(42)));
    assert_eq!(publisher.access_mode.as_deref(), Some("Shared"));
    let wire = serde_json::to_value(&stats).expect("detail fields serialize");
    assert_eq!(wire["msgOutCounter"], "9007199254740993");
}

#[test]
fn partition_metadata_and_partitioned_stats_preserve_missing_vs_empty_sections() {
    let metadata: serde_json::Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/broker/observe-b1/partition-metadata-success-synthetic-unverified.json"
    ))
    .expect("synthetic-unverified metadata fixture is valid JSON");
    let parsed_metadata = parse_topic_partition_metadata(&metadata).expect("metadata parses");
    assert_eq!(parsed_metadata.partitions, Some(2));
    assert_eq!(parsed_metadata.deleted, Some(false));

    let empty_stats: serde_json::Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/broker/observe-b1/partitioned-stats-empty-synthetic-unverified.json"
    ))
    .expect("synthetic-unverified empty fixture is valid JSON");
    let parsed_empty = parse_partitioned_topic_stats(&empty_stats, PartitionedStatsMode::Aggregate)
        .expect("missing sections stay representable");
    assert_eq!(parsed_empty.partition_count, None);
    assert_eq!(parsed_empty.aggregate, None);
    assert_eq!(parsed_empty.per_partition, None);

    let missing_fields: serde_json::Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/broker/observe-b1/partitioned-stats-missing-fields-synthetic-unverified.json"
    ))
    .expect("synthetic-unverified missing-fields fixture is valid JSON");
    let parsed_missing =
        parse_partitioned_topic_stats(&missing_fields, PartitionedStatsMode::PerPartition)
            .expect("missing fields stay representable");
    assert_eq!(parsed_missing.partition_count, None);
    assert_eq!(
        parsed_missing.per_partition,
        Some(std::collections::BTreeMap::new())
    );
}

#[test]
fn partitioned_stats_enforce_the_local_partition_budget_without_truncating() {
    let mut raw = serde_json::json!({
        "metadata": { "partitions": PARTITIONED_STATS_MAX_PARTITIONS + 1 }
    });
    let error = parse_partitioned_topic_stats(&raw, PartitionedStatsMode::PerPartition)
        .expect_err("declared partitions above the budget must fail closed");
    assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked);
    assert!(error.message.contains("256"));

    raw = serde_json::json!({ "partitions": {} });
    let parsed = parse_partitioned_topic_stats(&raw, PartitionedStatsMode::PerPartition)
        .expect("an explicit empty partition map is within budget");
    assert_eq!(parsed.returned_partition_count, Some(0));
    assert_eq!(
        parsed.per_partition,
        Some(std::collections::BTreeMap::new())
    );
    assert_eq!(PARTITIONED_STATS_MAX_CONCURRENCY, 1);
}

#[test]
fn partitioned_stats_retain_observation_metadata_and_explicit_partial_coverage() {
    let raw = serde_json::json!({
        "metadata": { "partitions": 4 },
        "observation": {
            "source": "adminRest",
            "units": {
                "msgRateIn": "msg/s",
                "msgThroughputIn": "B/s"
            },
            "observedAt": "2026-09-18T00:00:00Z"
        },
        "partitions": {
            "partition-0": { "msgRateIn": 1.0, "subscriptions": {} },
            "partition-1": { "msgRateIn": 2.0, "subscriptions": {} }
        },
        "failedPartitions": ["partition-2", "partition-3"]
    });

    let parsed = parse_partitioned_topic_stats(&raw, PartitionedStatsMode::PerPartition)
        .expect("explicit partial partition response must remain representable");

    let coverage = parsed.coverage.as_ref().expect("coverage is explicit");
    assert_eq!(coverage.covered, 2);
    assert_eq!(coverage.total, 4);
    assert_eq!(coverage.failed, vec!["partition-2", "partition-3"]);
    let observation = parsed.observation.as_ref().expect("metadata is explicit");
    assert_eq!(observation.source, "adminRest");
    assert_eq!(observation.units["msgRateIn"], "msg/s");
    assert_eq!(observation.units["msgThroughputIn"], "B/s");
    assert_eq!(observation.observed_at, "2026-09-18T00:00:00Z");
    assert!(
        parsed.aggregate.is_none(),
        "per-partition mode must not invent aggregate data"
    );
}

#[test]
fn aggregate_stats_preserve_broker_value_and_do_not_sum_partitions() {
    // Local synthetic-unverified payload; not a claim about the target Broker shape.
    let raw = serde_json::json!({
        "metadata": { "partitions": 2 },
        "observation": {
            "source": "adminRest",
            "units": { "msgRateIn": "msg/s" },
            "observedAt": "2026-09-18T00:00:00Z"
        },
        "aggregate": { "msgRateIn": 99.0, "subscriptions": {} },
        "partitions": {
            "partition-0": { "msgRateIn": 1.0, "subscriptions": {} },
            "partition-1": { "msgRateIn": 2.0, "subscriptions": {} }
        }
    });

    let parsed = parse_partitioned_topic_stats(&raw, PartitionedStatsMode::Aggregate)
        .expect("aggregate response must parse");
    assert_eq!(
        parsed
            .aggregate
            .as_ref()
            .and_then(|stats| stats.msg_rate_in),
        Some(99.0),
        "aggregate mode must preserve the broker-provided aggregate, not sum partitions"
    );
    assert_eq!(parsed.coverage.as_ref().unwrap().covered, 1);
    assert_eq!(parsed.coverage.as_ref().unwrap().total, 1);
    assert_eq!(parsed.observation.as_ref().unwrap().source, "adminRest");
    assert_eq!(
        parsed.observation.as_ref().unwrap().units["msgRateIn"],
        "msg/s"
    );
    assert_eq!(parsed.per_partition.as_ref().unwrap().len(), 2);
}

#[test]
fn one_failed_partition_reports_partial_coverage_without_synthesizing_aggregate() {
    // Local synthetic-unverified payload; not a claim about the target Broker shape.
    let raw = serde_json::json!({
        "metadata": { "partitions": 3 },
        "partitions": {
            "partition-0": { "msgRateIn": 1.0, "subscriptions": {} },
            "partition-1": { "msgRateIn": 2.0, "subscriptions": {} }
        },
        "failedPartitions": ["partition-2"]
    });

    let parsed = parse_partitioned_topic_stats(&raw, PartitionedStatsMode::PerPartition)
        .expect("single partition failure must remain representable");
    let coverage = parsed.coverage.as_ref().expect("coverage is explicit");
    assert_eq!(coverage.covered, 2);
    assert_eq!(coverage.total, 3);
    assert_eq!(coverage.failed, vec!["partition-2"]);
    assert!(
        parsed.aggregate.is_none(),
        "per-partition mode must not invent aggregate data"
    );
}

#[test]
fn duplicate_or_empty_failed_partitions_are_malformed() {
    for failed in [
        serde_json::json!(["partition-1", "partition-1"]),
        serde_json::json!([""]),
    ] {
        let raw = serde_json::json!({
            "metadata": { "partitions": 2 },
            "partitions": {
                "partition-0": { "msgRateIn": 1.0, "subscriptions": {} }
            },
            "failedPartitions": failed
        });
        let error = parse_partitioned_topic_stats(&raw, PartitionedStatsMode::PerPartition)
            .expect_err("failed partition identities must be unique and non-empty");
        assert_eq!(error.code, BrokerErrorCode::MalformedResponse);
    }
}

#[test]
fn partitioned_stats_accept_255_and_256_partitions_but_reject_257_without_truncation() {
    for count in [255usize, 256usize] {
        let mut partitions = serde_json::Map::new();
        for index in 0..count {
            partitions.insert(
                format!("partition-{index}"),
                serde_json::json!({ "msgRateIn": 0.0, "subscriptions": {} }),
            );
        }
        let raw = serde_json::json!({
            "metadata": { "partitions": count },
            "partitions": partitions
        });
        let parsed = parse_partitioned_topic_stats(&raw, PartitionedStatsMode::PerPartition)
            .expect("budget boundary must be accepted");
        assert_eq!(parsed.returned_partition_count, Some(count as u32));
        let coverage = parsed.coverage.as_ref().expect("coverage is explicit");
        assert_eq!(coverage.covered, count as u64);
        assert_eq!(coverage.total, count as u64);
        assert!(coverage.failed.is_empty());
    }

    let raw = serde_json::json!({ "metadata": { "partitions": 257 } });
    let error = parse_partitioned_topic_stats(&raw, PartitionedStatsMode::PerPartition)
        .expect_err("257 partitions must fail closed rather than truncate");
    assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked);
}

#[test]
fn a_counter_reset_has_no_negative_rate_or_fabricated_anomaly_delta() {
    assert_eq!(counter_rate(Some(100), Some(120), 1_000), Some(20.0));
    assert_eq!(counter_rate(Some(120), Some(100), 1_000), None);
    assert_eq!(counter_rate(Some(100), Some(100), 1_000), Some(0.0));
    assert_eq!(counter_rate(Some(100), Some(120), 0), None);
}

/// Phase 1 (spec §6.1, Phase 0 V1/V4b): the topic-level
/// `oldestBacklogMessageAgeSeconds` is not a usable source — it stayed `-1`
/// with a 20-entry backlog — so it is never parsed into a measured value.
/// Absent, `-1`, `-7`, `42` and `null` all leave the age `Unknown` under
/// either request scope; opened topics read the age per subscription
/// (`backlog_age.rs`).
#[test]
fn the_topic_level_backlog_age_is_never_trusted() {
    for reported in [
        None,
        Some(serde_json::json!(-1)),
        Some(serde_json::json!(-7)),
        Some(serde_json::json!(42)),
        Some(serde_json::Value::Null),
    ] {
        let mut raw = real_fixture();
        match &reported {
            None => {
                raw.as_object_mut()
                    .unwrap()
                    .remove("oldestBacklogMessageAgeSeconds");
            }
            Some(value) => raw["oldestBacklogMessageAgeSeconds"] = value.clone(),
        }
        for scope in [
            crate::broker::ports::AgeScope::Measured,
            crate::broker::ports::AgeScope::NotMeasured,
        ] {
            let stats = parse_topic_stats_with_scope(&raw, stats_scope_for(scope)).unwrap();
            assert_eq!(
                stats.oldest_backlog_message_age,
                BacklogAge::Unknown,
                "reported {reported:?} under {scope:?}"
            );
        }
        assert_eq!(
            parse_topic_stats(&raw).unwrap().oldest_backlog_message_age,
            BacklogAge::Unknown,
            "reported {reported:?} through parse_topic_stats"
        );
    }
}

#[test]
fn parse_with_scope_stamps_the_scope_that_was_actually_requested() {
    let raw = real_fixture();
    let measured = parse_topic_stats_with_scope(
        &raw,
        stats_scope_for(crate::broker::ports::AgeScope::Measured),
    )
    .unwrap();
    assert!(measured.stats_request_scope.earliest_time_in_backlog);
    let fallback = parse_topic_stats_with_scope(
        &raw,
        stats_scope_for(crate::broker::ports::AgeScope::NotMeasured),
    )
    .unwrap();
    assert!(!fallback.stats_request_scope.earliest_time_in_backlog);
    assert_eq!(parse_topic_stats(&raw).unwrap(), measured);
}

/// Real Pulsar leaves a partition it could not read out of `partitions` and sends no `failedPartitions` (captured on
/// 4.2.4: 3 declared, `-partition-1` missing). That is a partial answer, never a malformed one: the queue view's
/// "at least N" depends on it parsing.
#[test]
fn a_partition_pulsar_left_out_is_a_partial_answer_not_a_malformed_one() {
    let raw: serde_json::Value = serde_json::from_str(include_str!(
        "../../tests/fixtures/broker/queue/gap3-stats.json"
    ))
    .unwrap();
    let parsed = parse_partitioned_topic_stats(&raw, PartitionedStatsMode::PerPartition)
        .expect("partial, not malformed");
    assert_eq!(
        (parsed.partition_count, parsed.returned_partition_count),
        (Some(3), Some(2))
    );
    assert_eq!(parsed.per_partition.as_ref().map(BTreeMap::len), Some(2));
    assert_eq!(
        parsed.coverage, None,
        "Pulsar never named the failed partition: unknown, not invented"
    );
    // More returned than declared still does not add up.
    let mut over = raw.clone();
    over["metadata"]["partitions"] = serde_json::json!(1);
    let error =
        parse_partitioned_topic_stats(&over, PartitionedStatsMode::PerPartition).unwrap_err();
    assert_eq!(error.code, BrokerErrorCode::MalformedResponse);
}

/// Pulsar logs a negative unacked count and still reports it. Read as `u64` one such value failed the partition, the
/// whole per-partition map and with it every read of the topic; it is unknown instead.
#[test]
fn a_negative_unacked_count_reads_as_unknown_and_fails_nothing() {
    let mut raw: serde_json::Value = serde_json::from_str(include_str!(
        "../../tests/fixtures/broker/queue/demo-stats.json"
    ))
    .unwrap();
    let p1 = "persistent://public/penguin-final-demo/refund-requested-partition-1";
    raw["partitions"][p1]["subscriptions"]["audit-sink"]["unackedMessages"] = serde_json::json!(-1);
    raw["partitions"][p1]["subscriptions"]["audit-sink"]["consumers"][0]["unackedMessages"] =
        serde_json::json!(-1);
    let parsed = parse_partitioned_topic_stats(&raw, PartitionedStatsMode::PerPartition)
        .expect("not malformed");
    let partitions = parsed.per_partition.unwrap();
    let sub = |name: &str| {
        partitions[p1]
            .subscriptions
            .iter()
            .find(|s| s.name == name)
            .unwrap()
            .clone()
    };
    assert_eq!(sub("audit-sink").unacked_messages, None);
    assert_eq!(
        sub("audit-sink").consumers.unwrap()[0].unacked_messages,
        None
    );
    // Where the count is real it stays the broker's number.
    assert_eq!(sub("refund-worker").unacked_messages, Some(48));
}

/// Both partitioned-stats reads ask getEarliestTimeInBacklog=false (`AdminQueryProfile`), so every stats they carry,
/// each partition's included, says the backlog age was not asked for.
#[test]
fn partitioned_stats_carry_the_no_age_scope_they_were_read_with() {
    let raw = serde_json::json!({
        "aggregate": { "subscriptions": {} },
        "partitions": { "t-partition-0": { "subscriptions": {} }, "t-partition-1": { "subscriptions": {} } }
    });
    for mode in [
        PartitionedStatsMode::Aggregate,
        PartitionedStatsMode::PerPartition,
    ] {
        let parsed = parse_partitioned_topic_stats(&raw, mode).expect("parses");
        let partitions = parsed.per_partition.iter().flat_map(BTreeMap::values);
        let scopes: Vec<_> = parsed
            .aggregate
            .iter()
            .chain(partitions)
            .map(|stats| stats.stats_request_scope)
            .collect();
        assert_eq!(scopes, [TOPIC_STATS_NO_AGE_SCOPE; 3], "{mode:?}");
    }
}
