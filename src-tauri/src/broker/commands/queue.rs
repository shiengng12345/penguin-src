//! `broker_queue_snapshot`: the queue view's read of an opened topic (spec
//! §4.2, Invariant 9). Per-partition stats every refresh; the subscriptions'
//! cursors (`partitioned-internalStats`, or `internalStats` for a plain topic)
//! when asked (the page asks on a topic's first read in its run, when Send is
//! pressed, and while one of its sends is still being followed), when a message
//! is followed, and once on the first read of a topic in the app's run, so
//! Penguin has seen the cursors before the next send (`queue::CursorMemory`). A
//! read kept there that looks at the cursors also reads the stats once before
//! them. The page's first draw of a topic (`quick`) is the stats alone, kept out
//! of that memory; its read with the cursors follows at once.
//! All are loading reads, so the topic must be opened in this session first,
//! exactly like `broker_get_topic_workspace`.

use super::{admin_for_connection, full_topic_name};
use crate::broker::envelope::{BrokerError, BrokerErrorCode, BrokerSource, ResultEnvelope};
use crate::broker::internal_stats::parse_internal_stats;
use crate::broker::ports::{AgeScope, BrokerAdmin, PartitionedStatsMode, TopicRef};
use crate::broker::queue::{
    attach_cursors, locate, note_before, parse_partitioned_internal_stats, partition_index, partition_of, CursorMemory, CursorRead,
    FollowedMessage, PartitionCursors, QueueSnapshotDto, MAX_FOLLOWED_MESSAGES,
};
use crate::broker::stats::{parse_partitioned_topic_stats, parse_topic_stats_with_scope, stats_scope_for};
use crate::broker::topic_session::{not_opened_error, partition_mismatch_error, TopicSessionRegistry};
use std::collections::BTreeMap;

fn refused(message: &str) -> BrokerError {
    BrokerError { code: BrokerErrorCode::NotSupportedHere, message: message.to_owned(), retryable: false }
}

/// The topic's stats as Pulsar sent them: per partition for a partitioned topic, with no age measured.
async fn read_stats(admin: &dyn BrokerAdmin, topic: &TopicRef, partitioned: bool) -> Result<serde_json::Value, BrokerError> {
    if partitioned {
        admin.get_topic_partitioned_stats(topic, PartitionedStatsMode::PerPartition).await
    } else {
        admin.get_topic_stats_scoped(topic, AgeScope::NotMeasured).await
    }
}

/// Every partition's cursors by partition name, and why any partition's could not be read.
async fn read_cursors(admin: &dyn BrokerAdmin, topic: &TopicRef, partitioned: bool) -> Result<PartitionCursors, BrokerError> {
    if partitioned {
        parse_partitioned_internal_stats(&admin.get_topic_partitioned_internal_stats(topic).await?)
    } else {
        let stats = parse_internal_stats(&admin.get_topic_internal_stats(topic).await?)?;
        Ok((BTreeMap::from([(full_topic_name(topic), stats)]), BTreeMap::new()))
    }
}

/// The read itself, for a topic the caller has checked is opened (`partitioned` is the opened layout), with no
/// memory of earlier reads: a cursor past a message is never more than `passed`.
pub async fn queue_snapshot_of(
    admin: &dyn BrokerAdmin,
    topic: &TopicRef,
    partitioned: bool,
    cursors: bool,
    message_ids: &[FollowedMessage],
) -> Result<QueueSnapshotDto, BrokerError> {
    queue_snapshot_read(admin, None, topic, partitioned, cursors, message_ids).await
}

/// The read, kept in `memory` under its scope (a connection at one config version): a read is proven against what
/// Penguin's own earlier reads saw, and a topic's first read looks at its cursors too.
pub async fn queue_snapshot_read(
    admin: &dyn BrokerAdmin,
    memory: Option<(&CursorMemory, &str)>,
    topic: &TopicRef,
    partitioned: bool,
    cursors: bool,
    message_ids: &[FollowedMessage],
) -> Result<QueueSnapshotDto, BrokerError> {
    if !topic.persistent {
        return Err(refused("A non-persistent topic keeps no backlog or cursors: the queue view is for persistent topics."));
    }
    if message_ids.len() > MAX_FOLLOWED_MESSAGES {
        return Err(refused("At most 20 messages can be followed at once."));
    }
    let first = memory.is_some_and(|(memory, scope)| memory.first_look(scope, &full_topic_name(topic)));
    let cursors = cursors || !message_ids.is_empty() || first;
    let started = std::time::Instant::now();
    // Every look Penguin keeps also takes the numbers just before its cursors: the press of Send's look and a follow
    // read alike. A window counts an acknowledgement or a dispatch only from the earlier look's numbers after its
    // cursors up to these, so one landing while a read runs proves nothing (`queue::CursorMemory`). A failed one
    // leaves the windows on both sides of this read unproven.
    let before = if memory.is_some() && cursors { Some(read_stats(admin, topic, partitioned).await) } else { None };
    // The cursors first, then the stats: a subscription's numbers are then never older than its cursor, so an expiry
    // that moved a cursor past a followed message is always in them, and the next window counts only what lands after
    // them (`queue::CursorMemory`).
    let internal = if cursors { Some(read_cursors(admin, topic, partitioned).await) } else { None };
    let looked_at = std::time::Instant::now();
    let raw = read_stats(admin, topic, partitioned).await;
    let stats_elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    let raw = raw?;
    let (mut partitions, partition_count) = if partitioned {
        let parsed = parse_partitioned_topic_stats(&raw, PartitionedStatsMode::PerPartition)?;
        let rows = parsed
            .per_partition
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(name, stats)| {
                let index = partition_index(&name)?;
                let sent = &raw["partitions"][name.as_str()];
                Some(partition_of(index, name, &stats, sent))
            })
            .collect::<Vec<_>>();
        (rows, parsed.partition_count)
    } else {
        let stats = parse_topic_stats_with_scope(&raw, stats_scope_for(AgeScope::NotMeasured))?;
        (vec![partition_of(0, full_topic_name(topic), &stats, &raw)], None)
    };
    partitions.sort_by_key(|row| row.index);
    let metrics_are_lower_bounds = partitioned && partition_count.is_none_or(|n| (partitions.len() as u32) < n);
    let (cursors, cursor_error) = match internal {
        None => (CursorRead::NotRequested, None),
        Some(Ok((internal, failed))) => {
            attach_cursors(&mut partitions, &internal);
            // A partition whose cursors did not come back (or did not parse) proves nothing there; the others still do.
            let missing: Vec<String> = partitions
                .iter()
                .filter(|row| row.cursors.is_none())
                .map(|row| format!("`{}`: {}", row.name, failed.get(&row.name).map_or("no cursors came back", String::as_str)))
                .collect();
            let note = (!missing.is_empty()).then(|| missing.join("; "));
            (if internal.is_empty() && note.is_some() { CursorRead::Failed } else { CursorRead::Read }, note)
        }
        Some(Err(error)) => (CursorRead::Failed, Some(error.message)),
    };
    if let Some(Ok(before)) = &before {
        note_before(&mut partitions, before, partitioned);
    }
    if let Some((memory, scope)) = memory {
        memory.record(scope, looked_at, &mut partitions);
    }
    let progress = message_ids.iter().map(|id| locate(id, partitioned, &partitions)).collect();
    Ok(QueueSnapshotDto {
        full_name: full_topic_name(topic),
        partitioned,
        partition_count,
        metrics_are_lower_bounds,
        partitions,
        cursors,
        cursor_error,
        progress,
        observed_at: chrono::Utc::now().to_rfc3339(),
        stats_elapsed_ms,
    })
}

/// The session gate, then the read: only a topic opened in `session_id` of this connection at its current config
/// version is read, in the layout its open recorded; a `claimed` layout (the page's) that differs is refused. A
/// refusal reads nothing. What the read saw is kept in `memory` for this connection at this config version, whatever
/// session (the page's or an AI call's) read it.
#[allow(clippy::too_many_arguments)]
pub async fn queue_snapshot_gated(
    admin: &dyn BrokerAdmin,
    registry: &TopicSessionRegistry,
    memory: &CursorMemory,
    session_id: &str,
    connection_id: &str,
    config_version: i64,
    topic: &TopicRef,
    claimed: Option<bool>,
    cursors: bool,
    message_ids: &[FollowedMessage],
) -> Result<QueueSnapshotDto, BrokerError> {
    let layout = opened_layout(registry, session_id, connection_id, config_version, topic, claimed)?;
    let scope = format!("{connection_id}@{config_version}");
    queue_snapshot_read(admin, Some((memory, &scope)), topic, layout, cursors, message_ids).await
}

/// The layout a topic opened in `session_id` was opened in; refused when it was not opened there, or `claimed` differs.
fn opened_layout(
    registry: &TopicSessionRegistry,
    session_id: &str,
    connection_id: &str,
    config_version: i64,
    topic: &TopicRef,
    claimed: Option<bool>,
) -> Result<bool, BrokerError> {
    let full_name = full_topic_name(topic);
    match registry.opened_partitioned(session_id, connection_id, config_version, &full_name) {
        None => Err(not_opened_error(&full_name)),
        Some(layout) if claimed.is_some_and(|claim| claim != layout) => Err(partition_mismatch_error(&full_name)),
        Some(layout) => Ok(layout),
    }
}

/// The page's first draw of a topic: its stats alone (one request), behind the same session gate, kept out of the
/// cursor memory, so it neither uses up the topic's first look nor counts in any proof. The read with the cursors
/// follows at once, in its strict order.
pub async fn queue_numbers_gated(
    admin: &dyn BrokerAdmin,
    registry: &TopicSessionRegistry,
    session_id: &str,
    connection_id: &str,
    config_version: i64,
    topic: &TopicRef,
    claimed: Option<bool>,
) -> Result<QueueSnapshotDto, BrokerError> {
    let layout = opened_layout(registry, session_id, connection_id, config_version, topic, claimed)?;
    queue_snapshot_read(admin, None, topic, layout, false, &[]).await
}

/// One queue read of a topic opened in `session_id`. `claimed` is the caller's idea of the layout (the page's);
/// `None` takes the layout the open recorded (the AI tools).
pub async fn queue_snapshot_in_session(
    connection_id: &str,
    session_id: &str,
    topic: TopicRef,
    claimed: Option<bool>,
    cursors: bool,
    message_ids: &[FollowedMessage],
) -> Result<ResultEnvelope<QueueSnapshotDto>, String> {
    let (row, admin) = admin_for_connection(connection_id)?;
    let registry = TopicSessionRegistry::global();
    let result =
        queue_snapshot_gated(&admin, registry, CursorMemory::global(), session_id, &row.id, row.config_version, &topic, claimed, cursors, message_ids)
            .await;
    Ok(match result {
        Ok(dto) => ResultEnvelope::ok(dto, BrokerSource::AdminRest),
        Err(error) => ResultEnvelope::failed(error, BrokerSource::AdminRest),
    })
}

/// The page's queue read of a topic opened in this session. `partitioned` must be the layout the open recorded.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn broker_queue_snapshot(
    connection_id: String,
    session_id: String,
    tenant: String,
    namespace: String,
    topic: String,
    persistent: bool,
    partitioned: bool,
    cursors: bool,
    messages: Vec<FollowedMessage>,
    quick: Option<bool>,
) -> Result<ResultEnvelope<QueueSnapshotDto>, String> {
    let topic = TopicRef { tenant, namespace, topic, persistent };
    if quick != Some(true) {
        return queue_snapshot_in_session(&connection_id, &session_id, topic, Some(partitioned), cursors, &messages).await;
    }
    let (row, admin) = admin_for_connection(&connection_id)?;
    let result =
        queue_numbers_gated(&admin, TopicSessionRegistry::global(), &session_id, &row.id, row.config_version, &topic, Some(partitioned)).await;
    Ok(match result {
        Ok(dto) => ResultEnvelope::ok(dto, BrokerSource::AdminRest),
        Err(error) => ResultEnvelope::failed(error, BrokerSource::AdminRest),
    })
}
