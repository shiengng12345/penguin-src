//! One namespace's slice of `GET /admin/v2/broker-stats/topics` (spec §6.1;
//! Phase 0 V3, V6c). It is a periodic per-broker snapshot of the topics this
//! broker has loaded — reading it loads nothing — so it is the only metrics
//! source for the Topics table, the summary row and the Subscriptions page.
//! It carries no `earliestMsgPublishTimeInBacklog`, `unackedMessages` or
//! `blockedConsumerOnUnackedMsgs`; those stay "not measured" here.
//! Shape: `{ "<tenant>/<ns>": { "<bundle>": { "persistent" | "non-persistent":
//! { "<full topic name>": { stats } } } } }`. Topics are keyed by their exact
//! physical full name (partitions appear as `…-partition-N`).

use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use crate::broker::stats::SubscriptionType;
use crate::broker::stats_sentinels::normalize_subscription_type;
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq)]
pub struct SnapshotSubscription {
    pub sub_type: SubscriptionType,
    pub msg_backlog: Option<u64>,
    pub msg_rate_out: Option<f64>,
    /// `None` when the snapshot omitted `consumers` (unknown, never 0).
    pub consumer_count: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SnapshotTopic {
    pub msg_rate_in: Option<f64>,
    pub msg_rate_out: Option<f64>,
    pub storage_size: Option<u64>,
    pub backlog_size: Option<u64>,
    /// `None` when the snapshot omitted `publishers` (unknown, never 0).
    pub publisher_count: Option<u64>,
    pub subscriptions: Option<BTreeMap<String, SnapshotSubscription>>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct NamespaceSnapshot {
    pub topics: BTreeMap<String, SnapshotTopic>,
    /// `(seen, active)` when the snapshot is only some brokers' (behind a load balancer, not every broker answered):
    /// a topic it does not list may be loaded on a broker not seen, so it is unknown, never idle.
    pub unseen_brokers: Option<(usize, usize)>,
}

/// The key the admin adapter adds to a merged `broker-stats/topics` answer that did not reach every active broker.
pub const BROKERS_SEEN_KEY: &str = "__penguinBrokersSeen";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSnapshotTopic {
    #[serde(default)]
    msg_rate_in: Option<f64>,
    #[serde(default)]
    msg_rate_out: Option<f64>,
    #[serde(default)]
    storage_size: Option<u64>,
    #[serde(default)]
    backlog_size: Option<u64>,
    #[serde(default)]
    publishers: Option<Vec<Value>>,
    #[serde(default)]
    subscriptions: Option<BTreeMap<String, RawSnapshotSubscription>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSnapshotSubscription {
    #[serde(default)]
    msg_backlog: Option<u64>,
    #[serde(default)]
    msg_rate_out: Option<f64>,
    #[serde(default, rename = "type")]
    sub_type: Option<String>,
    #[serde(default)]
    consumers: Option<Vec<Value>>,
}

impl From<RawSnapshotSubscription> for SnapshotSubscription {
    fn from(raw: RawSnapshotSubscription) -> Self {
        Self {
            sub_type: normalize_subscription_type(raw.sub_type),
            msg_backlog: raw.msg_backlog,
            msg_rate_out: raw.msg_rate_out,
            consumer_count: raw.consumers.map(|list| list.len() as u64),
        }
    }
}

impl From<RawSnapshotTopic> for SnapshotTopic {
    fn from(raw: RawSnapshotTopic) -> Self {
        Self {
            msg_rate_in: raw.msg_rate_in,
            msg_rate_out: raw.msg_rate_out,
            storage_size: raw.storage_size,
            backlog_size: raw.backlog_size,
            publisher_count: raw.publishers.map(|list| list.len() as u64),
            subscriptions: raw.subscriptions.map(|subs| {
                subs.into_iter()
                    .map(|(name, sub)| (name, sub.into()))
                    .collect()
            }),
        }
    }
}

fn malformed(message: String) -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::MalformedResponse,
        message,
        retryable: false,
    }
}

fn object<'a>(
    value: &'a Value,
    what: &str,
) -> Result<&'a serde_json::Map<String, Value>, BrokerError> {
    value
        .as_object()
        .ok_or_else(|| malformed(format!("broker-stats/topics {what} must be a JSON object")))
}

pub fn parse_namespace_snapshot(
    raw: &Value,
    tenant: &str,
    namespace: &str,
) -> Result<NamespaceSnapshot, BrokerError> {
    let root = object(raw, "response")?;
    let mut snapshot = NamespaceSnapshot::default();
    if let Some(seen) = root.get(BROKERS_SEEN_KEY) {
        let count = |k: &str| seen.get(k).and_then(Value::as_u64).map(|n| n as usize);
        snapshot.unseen_brokers = count("seen").zip(count("active")).filter(|(s, a)| s < a);
    }
    let Some(bundles) = root.get(&format!("{tenant}/{namespace}")) else {
        return Ok(snapshot);
    };
    for (bundle, domains) in object(bundles, "namespace entry")? {
        for (domain, topics) in object(domains, &format!("bundle {bundle}"))? {
            if domain != "persistent" && domain != "non-persistent" {
                continue;
            }
            let prefix = format!("{domain}://{tenant}/{namespace}/");
            for (full_name, stats) in object(topics, &format!("{bundle}/{domain}"))? {
                if !full_name.starts_with(&prefix) {
                    return Err(malformed(format!(
                        "broker-stats/topics lists {full_name:?} under {tenant}/{namespace}"
                    )));
                }
                let parsed: RawSnapshotTopic =
                    serde_path_to_error::deserialize(stats).map_err(|e| {
                        malformed(format!(
                            "failed to parse broker-stats/topics `{full_name}` at `{}`: {}",
                            e.path(),
                            e.inner()
                        ))
                    })?;
                if snapshot
                    .topics
                    .insert(full_name.clone(), parsed.into())
                    .is_some()
                {
                    return Err(malformed(format!(
                        "broker-stats/topics lists {full_name:?} in more than one bundle"
                    )));
                }
            }
        }
    }
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::broker::envelope::BrokerErrorCode;
    use serde_json::json;

    fn fixture() -> serde_json::Value {
        serde_json::from_str(include_str!(
            "../../tests/fixtures/broker/console-p1/broker-stats-topics.json"
        ))
        .unwrap()
    }

    #[test]
    fn keeps_only_the_requested_namespace_across_bundles_and_domains() {
        let snapshot = parse_namespace_snapshot(&fixture(), "public", "p1").unwrap();
        let names: Vec<&str> = snapshot.topics.keys().map(String::as_str).collect();
        assert_eq!(
            names,
            [
                "non-persistent://public/p1/live",
                "persistent://public/p1/events-partition-0",
                "persistent://public/p1/events-partition-1",
                "persistent://public/p1/no-publishers",
                "persistent://public/p1/orders",
            ]
        );
    }

    #[test]
    fn absent_keys_stay_unknown_and_explicit_empty_lists_stay_known() {
        let snapshot = parse_namespace_snapshot(&fixture(), "public", "p1").unwrap();
        let orders = &snapshot.topics["persistent://public/p1/orders"];
        assert_eq!(orders.publisher_count, Some(1));
        let billing = &orders.subscriptions.as_ref().unwrap()["billing"];
        assert_eq!(billing.consumer_count, Some(0));
        assert_eq!(billing.msg_backlog, Some(14));
        assert_eq!(
            orders.subscriptions.as_ref().unwrap()["audit"].sub_type,
            SubscriptionType::Unset
        );
        let quiet = &snapshot.topics["persistent://public/p1/no-publishers"];
        assert_eq!(quiet.publisher_count, None);
        assert_eq!(
            quiet.subscriptions.as_ref().unwrap()["x"].consumer_count,
            None
        );
        assert_eq!(
            snapshot.topics["non-persistent://public/p1/live"].storage_size,
            None
        );
    }

    #[test]
    fn a_namespace_absent_from_the_snapshot_has_no_loaded_topics() {
        let snapshot = parse_namespace_snapshot(&fixture(), "public", "empty").unwrap();
        assert!(snapshot.topics.is_empty());
    }

    #[test]
    fn a_wrongly_typed_field_is_malformed_with_its_path() {
        let raw = json!({"public/p1": {"b": {"persistent": {"persistent://public/p1/t": {"msgRateIn": "fast"}}}}});
        let error = parse_namespace_snapshot(&raw, "public", "p1").unwrap_err();
        assert_eq!(error.code, BrokerErrorCode::MalformedResponse);
        assert!(error.message.contains("msgRateIn"), "{}", error.message);
    }

    #[test]
    fn a_topic_outside_its_namespace_key_is_rejected() {
        let raw = json!({"public/p1": {"b": {"persistent": {"persistent://public/p2/t": {}}}}});
        assert_eq!(
            parse_namespace_snapshot(&raw, "public", "p1")
                .unwrap_err()
                .code,
            BrokerErrorCode::MalformedResponse
        );
    }

    #[test]
    fn exotic_names_are_kept_exactly() {
        let raw = json!({"public/p1": {"b": {"persistent": {"persistent://public/p1/a b%20ü-partition-x": {"subscriptions": {}}}}}});
        let snapshot = parse_namespace_snapshot(&raw, "public", "p1").unwrap();
        assert!(snapshot
            .topics
            .contains_key("persistent://public/p1/a b%20ü-partition-x"));
    }
}
