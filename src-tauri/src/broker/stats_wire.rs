//! The private wire shapes for `broker::stats`, split out solely to keep
//! `stats.rs` under the module size cap (see its module doc for the
//! `Option`-vs-default and sentinel-normalization reasoning these types
//! exist to serve).
//!
//! These mirror Pulsar's JSON field names exactly via
//! `rename_all = "camelCase"` (plus one explicit rename for the `type`
//! keyword clash and one for `blockedConsumerOnUnackedMsgs`, whose name
//! does not follow the camelCase-of-the-field-name pattern) and are never
//! exposed outside `broker::stats`; callers only ever see the public
//! structs in `stats.rs`. Visibility here is `pub(super)`: visible to
//! `broker` and its descendants (which includes `broker::stats`), nothing
//! wider.
//!
//! There is deliberately no `#[serde(deny_unknown_fields)]` anywhere below
//! — an unknown field arriving in a future Pulsar release must never fail
//! the parse.

use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RawTopicStats {
    #[serde(default)]
    pub(super) msg_rate_in: Option<f64>,
    #[serde(default)]
    pub(super) msg_rate_out: Option<f64>,
    #[serde(default)]
    pub(super) msg_throughput_in: Option<f64>,
    #[serde(default)]
    pub(super) msg_throughput_out: Option<f64>,
    #[serde(default)]
    pub(super) average_msg_size: Option<f64>,
    #[serde(default)]
    pub(super) storage_size: Option<u64>,
    #[serde(default)]
    pub(super) backlog_size: Option<u64>,
    #[serde(default)]
    pub(super) msg_in_counter: Option<u64>,
    #[serde(default)]
    pub(super) msg_out_counter: Option<u64>,
    #[serde(default)]
    pub(super) owner_broker: Option<String>,
    // `None` means the Broker omitted publisher detail; `Some(vec![])` is an
    // explicit empty publisher list and must remain distinguishable.
    #[serde(default)]
    pub(super) publishers: Option<Vec<RawPublisherStats>>,
    #[serde(default)]
    pub(super) subscriptions: BTreeMap<String, RawSubscriptionStats>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RawPublisherStats {
    #[serde(default)]
    pub(super) producer_id: Option<serde_json::Value>,
    #[serde(default)]
    pub(super) producer_name: Option<String>,
    #[serde(default)]
    pub(super) address: Option<String>,
    #[serde(default)]
    pub(super) client_version: Option<String>,
    #[serde(default)]
    pub(super) access_mode: Option<String>,
    #[serde(default)]
    pub(super) msg_rate_in: Option<f64>,
    #[serde(default)]
    pub(super) msg_throughput_in: Option<f64>,
    #[serde(default)]
    pub(super) average_msg_size: Option<f64>,
    #[serde(default)]
    pub(super) connected_since: Option<serde_json::Value>,
    #[serde(default)]
    pub(super) metadata: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RawSubscriptionStats {
    #[serde(default)]
    pub(super) msg_backlog: Option<u64>,
    // Signed on the wire: Pulsar logs a negative unacked count and still reports it (`stats.rs` reads it as unknown).
    #[serde(default)]
    pub(super) unacked_messages: Option<i64>,
    #[serde(default)]
    pub(super) msg_rate_out: Option<f64>,
    #[serde(default, rename = "type")]
    pub(super) sub_type: Option<String>,
    // No #[serde(default)]: `Option<T>` fields are deserialized to `None`
    // when the key is missing without it (serde's built-in special case for
    // literal `Option<...>` field types), and that is exactly the behaviour
    // wanted here — see `SubscriptionStats::consumers` in `stats.rs` for why
    // "key absent" must stay distinguishable from "key present, empty array".
    pub(super) consumers: Option<Vec<RawConsumerStats>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RawConsumerStats {
    #[serde(default)]
    pub(super) consumer_name: Option<String>,
    #[serde(default)]
    pub(super) address: Option<String>,
    #[serde(default)]
    pub(super) client_version: Option<String>,
    #[serde(default)]
    pub(super) available_permits: Option<i64>,
    #[serde(default)]
    pub(super) unacked_messages: Option<i64>,
    #[serde(default)]
    pub(super) last_acked_timestamp: Option<i64>,
    #[serde(default)]
    pub(super) last_consumed_timestamp: Option<i64>,
    #[serde(default)]
    pub(super) msg_rate_out: Option<f64>,
    #[serde(default, rename = "blockedConsumerOnUnackedMsgs")]
    pub(super) blocked_on_unacked_msgs: Option<bool>,
}
