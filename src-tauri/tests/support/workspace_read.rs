//! The workspace-query call shared by the `broker_console_p1_workspace_refresh*`
//! suites: `build_topic_workspace` for `public/p1/<name>` on session "c1"/1.
use super::console_fixture::{topic, v6b_settings, MEASURED_QUERY, NO_AGE_QUERY};
use super::recording_broker::RecordingBroker;
use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::commands::{
    build_topic_workspace, TopicWorkspaceDto, WorkspaceGate, WorkspaceRequestDto,
};
use penguin_lib::broker::envelope::ResultEnvelope;
use penguin_lib::broker::ports::AgeScope;
use penguin_lib::broker::topic_session::TopicSessionRegistry;

/// `"GET <orders stats target>"` for each age scope, as a route override key.
pub fn orders_stats_key(scope: AgeScope) -> &'static str {
    let query = match scope {
        AgeScope::Measured => MEASURED_QUERY,
        AgeScope::NotMeasured => NO_AGE_QUERY,
    };
    Box::leak(format!("GET /admin/v2/persistent/public/p1/orders/stats?{query}").into_boxed_str())
}

/// Epoch ms `ago_ms` before this host's clock now (a relative fixture time).
pub fn ms_ago(ago_ms: i64) -> i64 {
    chrono::Utc::now().timestamp_millis() - ago_ms
}

pub fn gate(session: &str, name: &str, partitioned: bool) -> WorkspaceGate {
    WorkspaceGate {
        session_id: session.into(),
        connection_id: "c1".into(),
        config_version: 1,
        topic: topic(name),
        partitioned,
    }
}

pub fn request(age_scope: AgeScope) -> WorkspaceRequestDto {
    serde_json::from_value(serde_json::json!({
        "ageScope": if age_scope == AgeScope::Measured { "measured" } else { "notMeasured" },
        "internalStats": true,
        "inactivePolicy": true
    }))
    .unwrap()
}

pub async fn workspace_envelope(
    broker: &RecordingBroker,
    registry: &TopicSessionRegistry,
    gate: &WorkspaceGate,
    scope: AgeScope,
) -> ResultEnvelope<TopicWorkspaceDto> {
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).unwrap();
    build_topic_workspace(
        &admin,
        registry,
        gate,
        &request(scope),
        Some(&v6b_settings()),
    )
    .await
}

pub async fn workspace(
    broker: &RecordingBroker,
    registry: &TopicSessionRegistry,
    gate: &WorkspaceGate,
    scope: AgeScope,
) -> TopicWorkspaceDto {
    let envelope = workspace_envelope(broker, registry, gate, scope).await;
    envelope
        .data
        .unwrap_or_else(|| panic!("workspace failed: {:?}", envelope.error))
}
