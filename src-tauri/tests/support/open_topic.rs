//! The open-rule call shared by the `broker_console_p1_workspace_open*`
//! suites: `open_topic_with` for `public/p1/<name>` on session "c1"/1.
use super::console_fixture::{topic, v6b_settings};
use super::recording_broker::RecordingBroker;
use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::commands::{open_topic_with, OpenTopicRequest, OpenTopicResultDto};
use penguin_lib::broker::observe::ObserveValue;
use penguin_lib::broker::runtime_settings::BrokerRuntimeSettings;
use penguin_lib::broker::topic_session::TopicSessionRegistry;

pub async fn open(
    broker: &RecordingBroker,
    registry: &TopicSessionRegistry,
    session: &str,
    name: &str,
    confirmed: bool,
) -> OpenTopicResultDto {
    open_with(broker, registry, session, name, confirmed, &v6b_settings()).await
}

pub async fn open_with(
    broker: &RecordingBroker,
    registry: &TopicSessionRegistry,
    session: &str,
    name: &str,
    confirmed: bool,
    settings: &ObserveValue<BrokerRuntimeSettings>,
) -> OpenTopicResultDto {
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).unwrap();
    let request = OpenTopicRequest {
        session_id: session.into(),
        connection_id: "c1".into(),
        config_version: 1,
        topic: topic(name),
        confirmed,
    };
    open_topic_with(&admin, registry, &request, Some(settings))
        .await
        .expect("open")
}
