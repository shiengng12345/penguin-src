//! Canned Pulsar 4.2.4 responses for namespace `public/p1` (shapes recorded
//! in Phase 0: V2 aggregate `partitioned-stats` at the top level, V6b policy
//! bodies, V3 `broker-stats/topics`). Used by the offline Phase 1b tests.
use super::recording_broker::{Reply, Route};
use penguin_lib::broker::observe::{
    classify_request_target, ObserveFreshness, ObserveValue, TopicLoadClass,
};
use penguin_lib::broker::ports::TopicRef;
use penguin_lib::broker::runtime_settings::{reduce_runtime_configuration, BrokerRuntimeSettings};
use std::collections::HashMap;
use std::sync::Arc;

pub const MEASURED_QUERY: &str = "getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&excludePublishers=false&excludeConsumers=false";
pub const NO_AGE_QUERY: &str = "getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false";
pub const AGGREGATE_MEASURED_QUERY: &str = "perPartition=false&getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&excludePublishers=false&excludeConsumers=false";
pub const AGGREGATE_NO_AGE_QUERY: &str = "perPartition=false&getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false";

const SNAPSHOT: &str = include_str!("../fixtures/broker/console-p1/broker-stats-topics.json");
const INTERNAL: &str = include_str!("../fixtures/broker/topic-internal-stats.json");
pub const ORDERS_EARLIEST_MS: i64 = 1_792_160_213_695;

/// `orders` topic stats with `billing`'s oldest backlog entry published at
/// `earliest_billing` (`0` = not measured, `-1` = no backlog).
pub fn orders_stats(earliest_billing: i64) -> String {
    serde_json::json!({
        "msgRateIn": 2.5, "msgRateOut": 1.0, "msgInCounter": 120, "msgOutCounter": 100, "storageSize": 4096, "backlogSize": 1400,
        "publishers": [{"producerName": "p-1", "msgRateIn": 2.5}],
        "subscriptions": {
            "billing": {"msgBacklog": 14, "unackedMessages": 0, "msgRateOut": 1.0, "type": "Shared", "consumers": [], "earliestMsgPublishTimeInBacklog": earliest_billing},
            "audit": {"msgBacklog": 0, "unackedMessages": 0, "msgRateOut": 0.0, "type": "Shared", "consumers": [{"consumerName": "c-1", "blockedConsumerOnUnackedMsgs": false}], "earliestMsgPublishTimeInBacklog": if earliest_billing == 0 { 0 } else { -1 }}
        }
    })
    .to_string()
}

fn events_aggregate() -> String {
    serde_json::json!({
        "msgRateIn": 3.0, "msgRateOut": 2.0, "msgInCounter": 30, "storageSize": 300, "backlogSize": 30,
        "publishers": [],
        "subscriptions": {"s": {"msgBacklog": 7, "msgRateOut": 2.0, "type": "Failover", "consumers": [{"consumerName": "c-a"}], "earliestMsgPublishTimeInBacklog": ORDERS_EARLIEST_MS}},
        "metadata": {"partitions": 2, "deleted": false},
        "partitions": {}
    })
    .to_string()
}

fn zero_aggregate() -> String {
    serde_json::json!({"msgRateIn": 0.0, "msgRateOut": 0.0, "storageSize": 0, "backlogSize": 0, "publishers": [], "subscriptions": {}, "metadata": {"partitions": 2, "deleted": false}, "partitions": {}}).to_string()
}

const APPLIED_DEFAULT: &str = r#"{"inactiveTopicDeleteMode":"delete_when_no_subscriptions","maxInactiveDurationSeconds":60,"deleteWhileInactive":true}"#;

fn base(method: &str, target: &str) -> Reply {
    let measured = |path: &str| format!("{path}?{MEASURED_QUERY}");
    let no_age = |path: &str| format!("{path}?{NO_AGE_QUERY}");
    let orders = "/admin/v2/persistent/public/p1/orders/stats";
    match (method, target) {
        ("GET", "/admin/v2/persistent/public/p1") => Reply::json(
            200,
            serde_json::json!([
                "persistent://public/p1/orders",
                "persistent://public/p1/events-partition-0",
                "persistent://public/p1/events-partition-1",
                "persistent://public/p1/no-publishers",
                "persistent://public/p1/idle",
                "persistent://public/p1/half-partition-0",
                "persistent://public/p1/half-partition-1"
            ])
            .to_string(),
        ),
        ("GET", "/admin/v2/persistent/public/p1/partitioned") => Reply::json(
            200,
            serde_json::json!([
                "persistent://public/p1/events",
                "persistent://public/p1/half",
                "persistent://public/p1/ghost"
            ])
            .to_string(),
        ),
        ("GET", "/admin/v2/non-persistent/public/p1") => {
            Reply::json(200, r#"["non-persistent://public/p1/live"]"#)
        }
        ("GET", "/admin/v2/non-persistent/public/p1/partitioned") => Reply::json(200, "[]"),
        ("GET", "/admin/v2/broker-stats/topics") => Reply::json(200, SNAPSHOT),
        ("GET", "/admin/v2/namespaces/public/p1/inactiveTopicPolicies") => Reply::empty(200),
        ("GET", t) if t == measured(orders) => Reply::json(200, orders_stats(ORDERS_EARLIEST_MS)),
        ("GET", t) if t == no_age(orders) => Reply::json(200, orders_stats(0)),
        ("GET", t) if t == measured("/admin/v2/persistent/public/p1/idle/stats") => {
            Reply::json(200, orders_stats(-1))
        }
        ("GET", "/admin/v2/persistent/public/p1/orders/internalStats") => {
            Reply::json(200, INTERNAL)
        }
        ("GET", "/admin/v2/persistent/public/p1/orders/inactiveTopicPolicies?applied=true") => {
            Reply::json(200, APPLIED_DEFAULT)
        }
        ("GET", "/admin/v2/persistent/public/p1/idle/inactiveTopicPolicies?applied=true") => {
            Reply::json(200, APPLIED_DEFAULT)
        }
        ("GET", t)
            if t == format!(
                "/admin/v2/persistent/public/p1/events/partitioned-stats?{AGGREGATE_MEASURED_QUERY}"
            ) =>
        {
            Reply::json(200, events_aggregate())
        }
        ("GET", t)
            if t == format!(
                "/admin/v2/persistent/public/p1/ghost/partitioned-stats?{AGGREGATE_MEASURED_QUERY}"
            ) =>
        {
            Reply::json(200, zero_aggregate())
        }
        _ => Reply::json(404, r#"{"reason":"not part of the console fixture"}"#),
    }
}

/// The base fixture with per-request overrides keyed `"METHOD target"`.
pub fn console_route(overrides: Vec<(&'static str, Reply)>) -> Route {
    let overrides: HashMap<&'static str, Reply> = overrides.into_iter().collect();
    Arc::new(move |method: &str, target: &str, _body: &[u8]| {
        let key = format!("{method} {target}");
        overrides
            .get(key.as_str())
            .cloned()
            .unwrap_or_else(|| base(method, target))
    })
}

/// The broker keys local Pulsar 4.2.4 reports (Phase 0 V6b), including
/// `topicLevelPoliciesEnabled=true`.
pub fn v6b_settings() -> ObserveValue<BrokerRuntimeSettings> {
    let settings = reduce_runtime_configuration(&serde_json::json!({
        "statsUpdateFrequencyInSecs": "60",
        "brokerDeleteInactiveTopicsEnabled": "true",
        "brokerDeleteInactiveTopicsMode": "delete_when_no_subscriptions",
        "brokerDeleteInactiveTopicsFrequencySeconds": "60",
        "brokerDeleteInactiveTopicsMaxInactiveDurationSeconds": "",
        "brokerDeleteInactivePartitionedTopicMetadataEnabled": "false",
        "topicLevelPoliciesEnabled": "true"
    }))
    .expect("V6b settings reduce");
    ObserveValue::known(settings, ObserveFreshness::Live, "2026-10-16T08:00:00Z")
}

/// `v6b_settings` on a broker with topic-level policies off (Ruling F5): the
/// only settings under which a non-deleting namespace/broker policy opens an
/// idle topic without a confirm.
pub fn settings_without_topic_policies() -> ObserveValue<BrokerRuntimeSettings> {
    let mut settings = v6b_settings();
    settings
        .value
        .as_mut()
        .expect("known")
        .topic_level_policies_enabled = Some(false);
    settings
}

pub fn topic(name: &str) -> TopicRef {
    TopicRef {
        tenant: "public".into(),
        namespace: "p1".into(),
        topic: name.into(),
        persistent: true,
    }
}

/// Every recorded request is a registered, non-loading Admin read.
pub fn assert_non_loading(requests: &[String]) {
    for request in requests {
        let (method, target) = request.split_once(' ').expect("METHOD target");
        let operation = classify_request_target(method, target)
            .unwrap_or_else(|| panic!("unregistered {request}"));
        assert_eq!(
            operation.load_class(),
            TopicLoadClass::NonLoading,
            "{request} must not load a topic"
        );
    }
}

/// Every request whose registered load class is `Loading`, as its target.
pub fn loading_targets(requests: &[String]) -> Vec<String> {
    requests
        .iter()
        .filter_map(|request| {
            let (method, target) = request.split_once(' ')?;
            let operation = classify_request_target(method, target)
                .unwrap_or_else(|| panic!("unregistered {request}"));
            (operation.load_class() == TopicLoadClass::Loading).then(|| target.to_string())
        })
        .collect()
}
