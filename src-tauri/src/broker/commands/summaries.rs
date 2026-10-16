//! Non-loading namespace reads for the console (spec §3 ⌘K, §4.1 Topics,
//! §4.3 Send target chooser, §4.5 Subscriptions; Invariant 9). Everything
//! here issues only the namespace topic lists and `broker-stats/topics`;
//! `tests/broker_console_p1_summaries.rs` proves it with a recording broker.

use super::{admin_for_connection, stored_runtime_settings};
use crate::broker::envelope::{BrokerError, BrokerSource, ResultEnvelope};
use crate::broker::observe::{ObserveStatus, ObserveValue};
use crate::broker::ports::{BrokerAdmin, TopicRef};
use crate::broker::runtime_settings::BrokerRuntimeSettings;
use crate::broker::stats_snapshot::parse_namespace_snapshot;
use crate::broker::topic_folding::{fold_topics, partition_suffix};
use crate::broker::topic_summary::{
    summarize_namespace, NamespaceLists, StatsFrequencyDto, SummaryInput, TopicSummariesDto,
};
use serde::Serialize;
use std::collections::HashSet;

pub const ASSUMED_STATS_UPDATE_FREQUENCY_SECS: u64 = 60;

pub fn stats_frequency(
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> StatsFrequencyDto {
    match settings
        .filter(|observation| observation.status == ObserveStatus::Known)
        .and_then(|observation| observation.value.as_ref())
        .and_then(|settings| settings.stats_update_frequency_secs)
        .filter(|seconds| *seconds > 0)
    {
        Some(seconds) => StatsFrequencyDto {
            seconds,
            assumed: false,
        },
        None => StatsFrequencyDto {
            seconds: ASSUMED_STATS_UPDATE_FREQUENCY_SECS,
            assumed: true,
        },
    }
}

/// One domain's raw namespace lists: every physical topic (partitions
/// expanded) and the logical partitioned parents.
struct ListedTopics {
    all: Vec<String>,
    parents: Vec<String>,
}

async fn lists_for(
    admin: &dyn BrokerAdmin,
    tenant: &str,
    namespace: &str,
    persistent: bool,
) -> Result<ListedTopics, BrokerError> {
    let (all, parents) = if persistent {
        (
            admin.list_topics(tenant, namespace).await?,
            admin.list_partitioned_topics(tenant, namespace).await?,
        )
    } else {
        (
            admin.list_non_persistent_topics(tenant, namespace).await?,
            admin
                .list_non_persistent_partitioned_topics(tenant, namespace)
                .await?,
        )
    };
    Ok(ListedTopics { all, parents })
}

/// The non-persistent lists are optional coverage shared by the summaries
/// and the name index: a failure is one warning sentence, never a failed
/// call and never a silently shorter list presented as complete
/// (spec §3.2, Invariant 6).
async fn optional_non_persistent_lists(
    admin: &dyn BrokerAdmin,
    tenant: &str,
    namespace: &str,
    include: bool,
) -> (Option<ListedTopics>, Vec<String>) {
    if !include {
        return (None, Vec::new());
    }
    match lists_for(admin, tenant, namespace, false).await {
        Ok(lists) => (Some(lists), Vec::new()),
        Err(error) => (
            None,
            vec![format!(
                "Non-persistent topics are not listed: {}",
                error.message
            )],
        ),
    }
}

/// Whether a summary refresh reads `broker-stats/topics` (Ruling F1). A
/// poller that got 401/403 on the snapshot asks for `Skip` until a manual
/// refresh, so the lists stay fresh and the denied read is not repeated.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnapshotRequest {
    Include,
    Skip,
}

impl SnapshotRequest {
    /// The command's optional `include_snapshot`: omitted means include.
    pub fn from_flag(include_snapshot: Option<bool>) -> Self {
        if include_snapshot.unwrap_or(true) {
            Self::Include
        } else {
            Self::Skip
        }
    }
}

/// The summaries with the snapshot included (the default).
pub async fn build_topic_summaries(
    admin: &dyn BrokerAdmin,
    tenant: &str,
    namespace: &str,
    include_non_persistent: bool,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> ResultEnvelope<TopicSummariesDto> {
    build_topic_summaries_with(
        admin,
        tenant,
        namespace,
        include_non_persistent,
        SnapshotRequest::Include,
        settings,
    )
    .await
}

pub async fn build_topic_summaries_with(
    admin: &dyn BrokerAdmin,
    tenant: &str,
    namespace: &str,
    include_non_persistent: bool,
    snapshot_request: SnapshotRequest,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> ResultEnvelope<TopicSummariesDto> {
    let (persistent, (non_persistent, warnings), snapshot_raw) = tokio::join!(
        lists_for(admin, tenant, namespace, true),
        optional_non_persistent_lists(admin, tenant, namespace, include_non_persistent),
        async {
            match snapshot_request {
                SnapshotRequest::Include => Some(admin.get_broker_stats_topics().await),
                SnapshotRequest::Skip => None,
            }
        }
    );
    let persistent = match persistent {
        Ok(lists) => lists,
        Err(error) => return ResultEnvelope::failed(error, BrokerSource::AdminRest),
    };
    let observed_at = chrono::Utc::now().to_rfc3339();
    let snapshot = snapshot_raw
        .map(|raw| raw.and_then(|raw| parse_namespace_snapshot(&raw, tenant, namespace)));
    let dto = summarize_namespace(&SummaryInput {
        tenant,
        namespace,
        lists: NamespaceLists {
            persistent: &persistent.all,
            persistent_partitioned: &persistent.parents,
            non_persistent: non_persistent
                .as_ref()
                .map(|lists| (lists.all.as_slice(), lists.parents.as_slice())),
        },
        snapshot: snapshot.as_ref().map(Result::as_ref),
        snapshot_observed_at: &observed_at,
        stats_update_frequency: stats_frequency(settings),
    });
    let mut envelope = ResultEnvelope::ok(dto, BrokerSource::AdminRest);
    envelope.warnings = warnings;
    envelope
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicExistenceDto {
    pub full_name: String,
    pub exists: bool,
    pub partitioned: bool,
    pub partitions_listed: u32,
}

pub fn full_topic_name(topic: &TopicRef) -> String {
    let domain = if topic.persistent {
        "persistent"
    } else {
        "non-persistent"
    };
    format!(
        "{domain}://{}/{}/{}",
        topic.tenant, topic.namespace, topic.topic
    )
}

/// Existence from the namespace lists only. The partitioned list is
/// authoritative: a partitioned topic whose partitions the broker deleted
/// (metadata-only after inactive-topic GC) still exists. Also the Send
/// preflight's existence check (`send.rs::topic_exists`).
pub async fn find_topic_in_lists(
    admin: &dyn BrokerAdmin,
    topic: &TopicRef,
) -> Result<TopicExistenceDto, BrokerError> {
    find_topic_with_partitions(admin, topic)
        .await
        .map(|(existence, _)| existence)
}

/// `find_topic_in_lists` plus the listed partition names, sorted by index
/// (the open rule looks each one up in the snapshot, spec §4.2).
pub async fn find_topic_with_partitions(
    admin: &dyn BrokerAdmin,
    topic: &TopicRef,
) -> Result<(TopicExistenceDto, Vec<String>), BrokerError> {
    let ListedTopics { all, parents } =
        lists_for(admin, &topic.tenant, &topic.namespace, topic.persistent).await?;
    let full_name = full_topic_name(topic);
    let partitioned = parents.iter().any(|name| name == &full_name);
    let mut partitions: Vec<(u64, String)> = if partitioned {
        all.iter()
            .filter_map(|name| {
                partition_suffix(name)
                    .filter(|(parent, _)| *parent == full_name)
                    .map(|(_, index)| (index, name.clone()))
            })
            .collect()
    } else {
        Vec::new()
    };
    partitions.sort();
    partitions.dedup();
    let names: Vec<String> = partitions.into_iter().map(|(_, name)| name).collect();
    let existence = TopicExistenceDto {
        exists: partitioned || all.iter().any(|name| name == &full_name),
        partitioned,
        partitions_listed: names.len() as u32,
        full_name,
    };
    Ok((existence, names))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicNameDto {
    pub full_name: String,
    pub short_name: String,
    pub persistent: bool,
    pub partitioned: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TopicNamesListing {
    pub names: Vec<TopicNameDto>,
    pub warnings: Vec<String>,
}

pub async fn list_topic_names(
    admin: &dyn BrokerAdmin,
    tenant: &str,
    namespace: &str,
    include_non_persistent: bool,
) -> Result<TopicNamesListing, BrokerError> {
    let (persistent, (non_persistent, warnings)) = tokio::join!(
        lists_for(admin, tenant, namespace, true),
        optional_non_persistent_lists(admin, tenant, namespace, include_non_persistent),
    );
    let mut names = Vec::new();
    for lists in std::iter::once(persistent?).chain(non_persistent) {
        let parents: HashSet<&str> = lists.parents.iter().map(String::as_str).collect();
        for topic in fold_topics(&lists.all, &lists.parents) {
            names.push(TopicNameDto {
                partitioned: parents.contains(topic.full_name.as_str()),
                full_name: topic.full_name,
                short_name: topic.short_name,
                persistent: topic.persistent,
            });
        }
    }
    names.sort_by(|a, b| a.full_name.cmp(&b.full_name));
    Ok(TopicNamesListing { names, warnings })
}

/// `include_snapshot` defaults to `true` when the caller omits it.
#[tauri::command]
pub async fn broker_get_topic_summaries(
    connection_id: String,
    tenant: String,
    namespace: String,
    include_non_persistent: bool,
    include_snapshot: Option<bool>,
) -> Result<ResultEnvelope<TopicSummariesDto>, String> {
    let (row, admin) = admin_for_connection(&connection_id)?;
    let settings = stored_runtime_settings(&row);
    Ok(build_topic_summaries_with(
        &admin,
        &tenant,
        &namespace,
        include_non_persistent,
        SnapshotRequest::from_flag(include_snapshot),
        settings.as_ref(),
    )
    .await)
}

#[tauri::command]
pub async fn broker_find_topic(
    connection_id: String,
    tenant: String,
    namespace: String,
    topic: String,
    persistent: bool,
) -> Result<ResultEnvelope<TopicExistenceDto>, String> {
    let (_, admin) = admin_for_connection(&connection_id)?;
    let topic = TopicRef {
        tenant,
        namespace,
        topic,
        persistent,
    };
    Ok(match find_topic_in_lists(&admin, &topic).await {
        Ok(dto) => ResultEnvelope::ok(dto, BrokerSource::AdminRest),
        Err(error) => ResultEnvelope::failed(error, BrokerSource::AdminRest),
    })
}

#[tauri::command]
pub async fn broker_list_topic_names(
    connection_id: String,
    tenant: String,
    namespace: String,
    include_non_persistent: bool,
) -> Result<ResultEnvelope<Vec<TopicNameDto>>, String> {
    let (_, admin) = admin_for_connection(&connection_id)?;
    Ok(
        match list_topic_names(&admin, &tenant, &namespace, include_non_persistent).await {
            Ok(listing) => {
                let mut envelope = ResultEnvelope::ok(listing.names, BrokerSource::AdminRest);
                envelope.warnings = listing.warnings;
                envelope
            }
            Err(error) => ResultEnvelope::failed(error, BrokerSource::AdminRest),
        },
    )
}

#[cfg(test)]
#[path = "summaries_tests.rs"]
mod tests;
