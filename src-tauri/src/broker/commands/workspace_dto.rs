//! Wire DTOs for the session/open/workspace commands (split from
//! `workspace.rs` for the 400-line convention).

use crate::broker::inactive_policy::EffectiveInactivePolicy;
use crate::broker::observe::ObserveValue;
use crate::broker::topic_summary::TopicLoadState;
use serde::Serialize;

/// The §4.2 open rule's answer. `ConfirmRequired` carries the effective
/// policy (incl. `topicPolicyMayDiffer`, Ruling F5) the webview generates the
/// confirm sentence from; the topic is not opened until the user confirms.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum OpenTopicResultDto {
    Opened {
        #[serde(rename = "fullName")]
        full_name: String,
        #[serde(rename = "loadState")]
        load_state: TopicLoadState,
        policy: ObserveValue<EffectiveInactivePolicy>,
        partitioned: bool,
        #[serde(rename = "partitionsListed")]
        partitions_listed: u32,
    },
    ConfirmRequired {
        #[serde(rename = "fullName")]
        full_name: String,
        #[serde(rename = "loadState")]
        load_state: TopicLoadState,
        policy: ObserveValue<EffectiveInactivePolicy>,
        partitioned: bool,
        #[serde(rename = "partitionsListed")]
        partitions_listed: u32,
    },
    NotFound {
        #[serde(rename = "fullName")]
        full_name: String,
    },
}
