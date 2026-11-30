//! Session, open-rule and workspace commands (spec §3, §4.2, §6.1;
//! Invariant 9). Every loading read in Phase 1 is reachable only through
//! `broker_get_topic_workspace`, which consults `TopicSessionRegistry` before
//! it builds a single request. `broker_open_topic` itself issues only
//! non-loading reads.

use super::{
    admin_for_connection, build_topic_workspace, find_topic_with_partitions, full_topic_name,
    load_row, stored_runtime_settings, OpenTopicResultDto, TopicWorkspaceDto, WorkspaceGate,
    WorkspaceRequestDto,
};
use crate::broker::envelope::{BrokerError, BrokerSource, ResultEnvelope};
use crate::broker::inactive_policy::read_policy_before_open;
use crate::broker::observe::ObserveValue;
use crate::broker::open_rule::confirm_required;
use crate::broker::ports::{BrokerAdmin, TopicRef};
use crate::broker::runtime_settings::BrokerRuntimeSettings;
use crate::broker::stats_snapshot::parse_namespace_snapshot;
use crate::broker::topic_session::{not_opened_error, stale_session_error, TopicSessionRegistry};
use crate::broker::topic_summary::classify_row;

/// Starts a new topic session for the connection's current configuration
/// and ends the page's older sessions of that connection. The webview calls this
/// whenever the active connection identity (id, config version,
/// fingerprint) changes — a reconnect or a connection switch.
#[tauri::command]
pub async fn broker_begin_topic_session(connection_id: String) -> Result<String, String> {
    begin_topic_session_for(connection_id, crate::broker::topic_session::SessionOwner::Page).await
}

/// The command's work for any owner (the AI tools begin `Ai` / `Call` sessions, which never end the page's).
pub async fn begin_topic_session_for(connection_id: String, owner: crate::broker::topic_session::SessionOwner) -> Result<String, String> {
    let row = load_row(&connection_id)?;
    Ok(TopicSessionRegistry::global().begin_for(owner, &row.id, row.config_version))
}

/// Closing a tab stops its workspace refresh: later reads for it are refused.
#[tauri::command]
pub async fn broker_close_topic(session_id: String, full_name: String) -> Result<(), String> {
    TopicSessionRegistry::global().close(&session_id, &full_name);
    Ok(())
}

pub struct OpenTopicRequest {
    pub session_id: String,
    pub connection_id: String,
    pub config_version: i64,
    pub topic: TopicRef,
    pub confirmed: bool,
}

/// Spec §4.2. Reads only non-loading sources (the topic lists,
/// `broker-stats/topics`, the namespace policy) and the stored broker keys
/// (Invariant 9); marks the topic opened only when no confirm is needed or
/// it was given. The snapshot is read now, so its age never exceeds one
/// `statsUpdateFrequencyInSecs`; no snapshot access is an unknown load state,
/// which the rule treats like idle.
pub async fn open_topic_with(
    admin: &dyn BrokerAdmin,
    registry: &TopicSessionRegistry,
    request: &OpenTopicRequest,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> Result<OpenTopicResultDto, BrokerError> {
    if !registry.has_session(
        &request.session_id,
        &request.connection_id,
        request.config_version,
    ) {
        return Err(stale_session_error());
    }
    let topic = &request.topic;
    // All non-loading and independent: side by side (the two lists in turn, as long as the snapshot's own two steps),
    // four requests at most, the connection's whole pool. A topic that turns out missing wasted the other two.
    let (found, snapshot_raw, policy) = tokio::join!(
        find_topic_with_partitions(admin, topic),
        admin.get_broker_stats_topics(),
        read_policy_before_open(admin, &topic.tenant, &topic.namespace, settings)
    );
    let (existence, partition_names) = found?;
    if !existence.exists {
        return Ok(OpenTopicResultDto::NotFound {
            full_name: existence.full_name,
        });
    }
    let snapshot = snapshot_raw
        .and_then(|raw| parse_namespace_snapshot(&raw, &topic.tenant, &topic.namespace));
    let physical = if existence.partitioned {
        partition_names
    } else {
        vec![existence.full_name.clone()]
    };
    // The table's own classification (a gap in the listed partitions is
    // partial there too, Ruling B16), so the table and the open rule agree.
    let (load_state, _, _) = classify_row(existence.partitioned, &physical, snapshot.as_ref());
    let full_name = existence.full_name;
    if confirm_required(load_state, &policy) && !request.confirmed {
        return Ok(OpenTopicResultDto::ConfirmRequired {
            full_name,
            load_state,
            policy,
            partitioned: existence.partitioned,
            partitions_listed: existence.partitions_listed,
        });
    }
    registry.mark_opened(
        &request.session_id,
        &request.connection_id,
        request.config_version,
        &full_name,
        existence.partitioned,
    )?;
    Ok(OpenTopicResultDto::Opened {
        full_name,
        load_state,
        policy,
        partitioned: existence.partitioned,
        partitions_listed: existence.partitions_listed,
    })
}

#[tauri::command]
pub async fn broker_open_topic(
    connection_id: String,
    session_id: String,
    tenant: String,
    namespace: String,
    topic: String,
    persistent: bool,
    confirmed: bool,
) -> Result<ResultEnvelope<OpenTopicResultDto>, String> {
    let (row, admin) = admin_for_connection(&connection_id)?;
    let settings = stored_runtime_settings(&row);
    let request = OpenTopicRequest {
        session_id,
        connection_id: row.id.clone(),
        config_version: row.config_version,
        topic: TopicRef {
            tenant,
            namespace,
            topic,
            persistent,
        },
        confirmed,
    };
    Ok(
        match open_topic_with(
            &admin,
            TopicSessionRegistry::global(),
            &request,
            settings.as_ref(),
        )
        .await
        {
            Ok(dto) => ResultEnvelope::ok(dto, BrokerSource::AdminRest),
            Err(error) => ResultEnvelope::failed(error, BrokerSource::AdminRest),
        },
    )
}

/// One workspace refresh of a topic opened in this session (spec §6.1).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn broker_get_topic_workspace(
    connection_id: String,
    session_id: String,
    tenant: String,
    namespace: String,
    topic: String,
    persistent: bool,
    partitioned: bool,
    request: WorkspaceRequestDto,
) -> Result<ResultEnvelope<TopicWorkspaceDto>, String> {
    // 1a's shared preamble (Ruling F4); building the pooled adapter issues no
    // request, so the not-opened gate below still precedes every broker read.
    let (row, admin) = admin_for_connection(&connection_id)?;
    let gate = WorkspaceGate {
        session_id,
        connection_id: row.id.clone(),
        config_version: row.config_version,
        topic: TopicRef {
            tenant,
            namespace,
            topic,
            persistent,
        },
        partitioned,
    };
    let registry = TopicSessionRegistry::global();
    let full_name = full_topic_name(&gate.topic);
    if !registry.is_opened(
        &gate.session_id,
        &gate.connection_id,
        gate.config_version,
        &full_name,
    ) {
        return Ok(ResultEnvelope::failed(
            not_opened_error(&full_name),
            BrokerSource::AdminRest,
        ));
    }
    let settings = stored_runtime_settings(&row);
    Ok(build_topic_workspace(&admin, registry, &gate, &request, settings.as_ref()).await)
}
