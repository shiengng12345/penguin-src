//! Helpers shared by the `broker_console_p1_live_*` suites: the product
//! adapter behind a recording proxy to the local broker, scratch topic refs,
//! one open-topic session and the workspace request the webview sends.
use super::recording_broker::RecordingBroker;
use super::scratch::{Scratch, ADMIN};
use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::commands::{
    build_topic_workspace, open_topic_with, OpenTopicRequest, OpenTopicResultDto,
    TopicWorkspaceDto, WorkspaceGate, WorkspaceRequestDto,
};
use penguin_lib::broker::envelope::ResultEnvelope;
use penguin_lib::broker::observe::ObserveValue;
use penguin_lib::broker::ports::{AgeScope, TopicRef};
use penguin_lib::broker::runtime_settings::BrokerRuntimeSettings;
use penguin_lib::broker::topic_session::TopicSessionRegistry;

pub const CONNECTION: &str = "live";

pub fn expect(status: u16, wanted: u16, what: &str) -> Result<(), String> {
    (status == wanted)
        .then_some(())
        .ok_or_else(|| format!("{what}: HTTP {status}, expected {wanted}"))
}

pub fn topic(s: &Scratch, name: &str) -> TopicRef {
    TopicRef {
        tenant: s.tenant().into(),
        namespace: s.namespace(),
        topic: name.into(),
        persistent: true,
    }
}

/// The product adapter, pointed at a recording proxy in front of the local
/// Admin endpoint, so every request it sends is logged and classified; a
/// write outside the scratch namespace `ns` is refused, never forwarded.
pub async fn proxy_admin(ns: &str) -> (RecordingBroker, PulsarAdminRest) {
    let proxy = RecordingBroker::scratch_proxy(ADMIN, ns).await;
    let admin = PulsarAdminRest::new(proxy.url.clone(), 10_000, true, None).expect("adapter");
    (proxy, admin)
}

pub fn workspace_request(scope: AgeScope) -> WorkspaceRequestDto {
    WorkspaceRequestDto {
        age_scope: scope,
        internal_stats: true,
        inactive_policy: true,
        observe: Default::default(),
    }
}

/// One live session (connection `live`, config version 1) on a fresh registry.
pub struct LiveSession {
    pub registry: TopicSessionRegistry,
    pub session: String,
}

impl LiveSession {
    pub fn begin() -> Self {
        let registry = TopicSessionRegistry::new();
        let session = registry.begin(CONNECTION, 1);
        Self { registry, session }
    }

    /// The §4.2 open rule with the user's confirm already given.
    pub async fn open(
        &self,
        admin: &PulsarAdminRest,
        s: &Scratch,
        name: &str,
        settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
    ) -> Result<OpenTopicResultDto, String> {
        let request = OpenTopicRequest {
            session_id: self.session.clone(),
            connection_id: CONNECTION.into(),
            config_version: 1,
            topic: topic(s, name),
            confirmed: true,
        };
        open_topic_with(admin, &self.registry, &request, settings)
            .await
            .map_err(|e| format!("open {name}: {}", e.message))
    }

    pub async fn workspace(
        &self,
        admin: &PulsarAdminRest,
        s: &Scratch,
        name: &str,
        partitioned: bool,
        scope: AgeScope,
        settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
    ) -> ResultEnvelope<TopicWorkspaceDto> {
        let gate = WorkspaceGate {
            session_id: self.session.clone(),
            connection_id: CONNECTION.into(),
            config_version: 1,
            topic: topic(s, name),
            partitioned,
        };
        build_topic_workspace(
            admin,
            &self.registry,
            &gate,
            &workspace_request(scope),
            settings,
        )
        .await
    }
}
