//! The opened-topic workspace read (spec §4.2, §6.1; Invariant 9), split
//! from `workspace.rs` for the 400-line convention. It is the only Phase 1
//! path that issues loading reads, and it consults `TopicSessionRegistry`
//! before it builds a single request.

use super::topic_detail::{known_observation, observe_error_value};
use super::workspace::listed_indices_are_contiguous;
use super::{
    build_topic_observations, find_topic_with_partitions, full_topic_name, ObservedWorkspaceDto,
    SubscriptionAgeDto, TopicWorkspaceDto, WorkspaceRequestDto, OLDEST_BACKLOG_THRESHOLD_SECS,
};
use crate::broker::anomaly::{self, AnomalyKind};
use crate::broker::backlog_age::{subscription_age_checks, subscription_backlog_ages};
use crate::broker::envelope::{BrokerErrorCode, BrokerSource, ResultEnvelope};
use crate::broker::inactive_policy::{
    parse_inactive_topic_policies, read_namespace_inactive_policy, read_policy_before_open,
    resolve_applied,
};
use crate::broker::internal_stats::parse_internal_stats;
use crate::broker::observe::{ObserveStatus, ObserveValue};
use crate::broker::ports::{BrokerAdmin, TopicRef};
use crate::broker::runtime_settings::BrokerRuntimeSettings;
use crate::broker::stats::{parse_topic_stats_with_scope, stats_scope_for};
use crate::broker::topic_session::{
    not_opened_error, partition_mismatch_error, TopicSessionRegistry,
};

/// Which opened topic a workspace read is for. `partitioned` is the
/// webview's claim; it must equal the layout the open rule recorded, or the
/// read is refused before any request (review I3).
pub struct WorkspaceGate {
    pub session_id: String,
    pub connection_id: String,
    pub config_version: i64,
    pub topic: TopicRef,
    pub partitioned: bool,
}

/// Whether the inactive-topic policy deletes this (now missing) topic. The
/// namespace policy and broker keys (both non-loading) settle it only when no
/// topic-level policy can override them (Ruling F5); otherwise the applied
/// policy an earlier refresh of this open observed decides, and without one
/// the verdict is unknown (`None`, Invariant 6; Ruling B18). The applied
/// policy is never read here: `?applied=true` is a loading read.
async fn policy_verdict(
    admin: &dyn BrokerAdmin,
    registry: &TopicSessionRegistry,
    gate: &WorkspaceGate,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> Option<bool> {
    let topic = &gate.topic;
    let policy = read_policy_before_open(admin, &topic.tenant, &topic.namespace, settings).await;
    match (policy.status, policy.value) {
        (ObserveStatus::Known, Some(value)) if !value.topic_policy_may_differ => {
            Some(value.deletes)
        }
        _ => registry.applied_deletes(
            &gate.session_id,
            &gate.connection_id,
            gate.config_version,
            &full_topic_name(topic),
        ),
    }
}

async fn missing(
    admin: &dyn BrokerAdmin,
    registry: &TopicSessionRegistry,
    gate: &WorkspaceGate,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
    partitions_only: bool,
) -> ResultEnvelope<TopicWorkspaceDto> {
    let full_name = full_topic_name(&gate.topic);
    let deleted_by_inactive_policy = policy_verdict(admin, registry, gate, settings).await;
    let dto = if partitions_only {
        TopicWorkspaceDto::PartitionsDeleted {
            full_name,
            deleted_by_inactive_policy,
        }
    } else {
        TopicWorkspaceDto::Gone {
            full_name,
            deleted_by_inactive_policy,
        }
    };
    ResultEnvelope::ok(dto, BrokerSource::AdminRest)
}

/// The opened-topic workspace read (spec §4.2, §6.1). Refuses, before any
/// HTTP request, a topic the session registry does not hold (Invariant 9).
pub async fn build_topic_workspace(
    admin: &dyn BrokerAdmin,
    registry: &TopicSessionRegistry,
    gate: &WorkspaceGate,
    request: &WorkspaceRequestDto,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> ResultEnvelope<TopicWorkspaceDto> {
    let full_name = full_topic_name(&gate.topic);
    // Invariant 9: nothing below runs for a topic this live session has not
    // opened. The open rule recorded the layout from the topic lists; the
    // webview's flag must agree, otherwise a stale tab could read a
    // partitioned parent's `/stats`, get 404 and be told the topic was
    // deleted (review I3).
    match registry.opened_partitioned(
        &gate.session_id,
        &gate.connection_id,
        gate.config_version,
        &full_name,
    ) {
        None => {
            return ResultEnvelope::failed(not_opened_error(&full_name), BrokerSource::AdminRest)
        }
        Some(recorded) if recorded != gate.partitioned => {
            return ResultEnvelope::failed(
                partition_mismatch_error(&full_name),
                BrokerSource::AdminRest,
            )
        }
        Some(_) => {}
    }
    // A partitioned topic's lists (non-loading) come first: with no partition
    // listed, `partitioned-stats` would load the deleted partitions again
    // (Phase 0 V6c), so it is never sent then.
    let listed_partitions = if gate.partitioned {
        match find_topic_with_partitions(admin, &gate.topic).await {
            Ok((existence, _)) if !existence.exists => {
                return missing(admin, registry, gate, settings, false).await
            }
            Ok((existence, _)) if !existence.partitioned => {
                return ResultEnvelope::failed(
                    partition_mismatch_error(&full_name),
                    BrokerSource::AdminRest,
                )
            }
            Ok((existence, _)) if existence.partitions_listed == 0 => {
                return missing(admin, registry, gate, settings, true).await
            }
            Ok((_, names)) => Some(names),
            Err(error) => return ResultEnvelope::failed(error, BrokerSource::AdminRest),
        }
    } else {
        None
    };
    let started = std::time::Instant::now();
    let raw = if gate.partitioned {
        admin
            .get_partitioned_stats_aggregate_scoped(&gate.topic, request.age_scope)
            .await
    } else {
        admin
            .get_topic_stats_scoped(&gate.topic, request.age_scope)
            .await
    };
    let stats_elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    let now = chrono::Utc::now();
    let raw = match raw {
        Ok(raw) => raw,
        Err(error) if error.code == BrokerErrorCode::NotFound => {
            // A 404 is "gone" only when the (non-loading) topic lists agree;
            // otherwise it is reported as the error it is, never as a deletion.
            return match find_topic_with_partitions(admin, &gate.topic).await {
                Ok((existence, _)) if !existence.exists => {
                    missing(admin, registry, gate, settings, false).await
                }
                Ok(_) => ResultEnvelope::failed(error, BrokerSource::AdminRest),
                Err(list_error) => ResultEnvelope::failed(list_error, BrokerSource::AdminRest),
            };
        }
        Err(error) => return ResultEnvelope::failed(error, BrokerSource::AdminRest),
    };
    let stats = match parse_topic_stats_with_scope(&raw, stats_scope_for(request.age_scope)) {
        Ok(stats) => stats,
        Err(error) => return ResultEnvelope::failed(error, BrokerSource::AdminRest),
    };
    // Unreported stays `None` (Invariant 6), never a guessed count.
    let partition_count = if gate.partitioned {
        raw.get("metadata")
            .and_then(|metadata| metadata.get("partitions"))
            .and_then(serde_json::Value::as_u64)
            .and_then(|count| u32::try_from(count).ok())
    } else {
        None
    };
    // Fewer listed partitions than the topic reports (or an unreported
    // count, or a gap in the listed indices) means the aggregate covers only
    // part of the topic: its metrics are lower bounds (Invariant 6, Ruling
    // B16 after open).
    let partitions_listed = listed_partitions
        .as_ref()
        .map(|names| u32::try_from(names.len()).unwrap_or(u32::MAX));
    let metrics_are_lower_bounds = listed_partitions.as_ref().is_some_and(|names| {
        let fewer_than_reported = match partition_count {
            Some(count) => names.len() < count as usize,
            None => true,
        };
        fewer_than_reported || !listed_indices_are_contiguous(names)
    });
    let ages = subscription_backlog_ages(&raw, request.age_scope, now.timestamp_millis());
    let (age_anomalies, age_indeterminate) = subscription_age_checks(
        &gate.topic.topic,
        &stats,
        &ages,
        OLDEST_BACKLOG_THRESHOLD_SECS,
    );
    let subscription_ages = ages
        .into_iter()
        .map(|(subscription, age)| SubscriptionAgeDto { subscription, age })
        .collect();
    let internal = if gate.partitioned {
        // Phase 1 has no per-partition ledger read; 1e's Ledger section says so in one sentence.
        ObserveValue::not_requested("Ledger detail is not read for a partitioned topic in Phase 1.")
    } else if request.internal_stats {
        match admin.get_topic_internal_stats(&gate.topic).await {
            Ok(raw) => match parse_internal_stats(&raw) {
                Ok(value) => known_observation(value),
                Err(error) => observe_error_value(&error, false),
            },
            Err(error) => observe_error_value(&error, false),
        }
    } else {
        ObserveValue::not_requested("Ledger detail was not requested.")
    };
    let inactive_policy = if request.inactive_policy {
        let (applied, namespace) = tokio::join!(
            admin.get_topic_inactive_topic_policies_applied(&gate.topic),
            read_namespace_inactive_policy(admin, &gate.topic.tenant, &gate.topic.namespace)
        );
        let applied = applied.and_then(|body| parse_inactive_topic_policies(body.as_ref()));
        let policy = resolve_applied(&applied, &namespace, settings);
        if let (ObserveStatus::Known, Some(value)) = (policy.status, policy.value.as_ref()) {
            registry.record_applied_deletes(
                &gate.session_id,
                &gate.connection_id,
                gate.config_version,
                &full_name,
                value.deletes,
            );
        }
        policy
    } else {
        ObserveValue::not_requested("The effective inactive-topic policy was not requested.")
    };
    let observe = build_topic_observations(admin, &gate.topic, &request.observe).await;
    // The topic-scoped backlog-age check reads the never-trusted topic-level
    // field (always indeterminate); replace it with the per-subscription checks.
    let topic_level_age = |kind: AnomalyKind, subscription: &Option<String>| {
        kind == AnomalyKind::BacklogOlderThanThreshold && subscription.is_none()
    };
    let mut anomalies =
        anomaly::derive_anomalies(&gate.topic.topic, &stats, OLDEST_BACKLOG_THRESHOLD_SECS);
    anomalies.retain(|a| !topic_level_age(a.kind, &a.subscription));
    anomalies.extend(age_anomalies);
    let mut indeterminate = anomaly::derive_indeterminate_checks(&gate.topic.topic, &stats);
    indeterminate.retain(|c| !topic_level_age(c.kind, &c.subscription));
    indeterminate.extend(age_indeterminate);
    ResultEnvelope::ok(
        TopicWorkspaceDto::Observed(Box::new(ObservedWorkspaceDto {
            full_name,
            partitioned: gate.partitioned,
            age_scope: request.age_scope,
            stats,
            partition_count,
            partitions_listed,
            metrics_are_lower_bounds,
            subscription_ages,
            internal,
            inactive_policy,
            anomalies,
            indeterminate,
            observe,
            stats_elapsed_ms,
            observed_at: now.to_rfc3339(),
        })),
        BrokerSource::AdminRest,
    )
}
