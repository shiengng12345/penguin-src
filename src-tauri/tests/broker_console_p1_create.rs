//! Spec §4.6, §6.2, §8; Invariants 1 and 7; Ruling B14 M5. Offline against
//! a recording broker. Unconfirmed PUTs (B14 M3, B20) live in
//! `broker_console_p1_create_unconfirmed.rs`.
mod support;

use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::commands::{
    create_topic_policy_with, create_topic_with, validate_topic_name, CreateTopicErrorCode,
    CreateTopicRequestDto, CreateTopicResultDto, MAX_CREATE_PARTITIONS,
};
use penguin_lib::broker::observe::ObserveStatus;
use penguin_lib::broker::security::WriteGuard;
use support::console_fixture::{console_route, v6b_settings};
use support::recording_broker::{RecordingBroker, Reply};

fn create(name: &str, partitions: u32) -> CreateTopicRequestDto {
    serde_json::from_value(serde_json::json!({
        "tenant": "public", "namespace": "p1", "name": name, "persistent": true, "partitions": partitions
    }))
    .unwrap()
}

async fn run_with_timeout(
    broker: &RecordingBroker,
    read_only: bool,
    timeout_ms: u64,
    request: &CreateTopicRequestDto,
) -> CreateTopicResultDto {
    let admin = PulsarAdminRest::new(broker.url.clone(), timeout_ms, true, None).unwrap();
    create_topic_with(&admin, &admin, &WriteGuard::new(read_only), request).await
}

async fn run(
    broker: &RecordingBroker,
    read_only: bool,
    request: &CreateTopicRequestDto,
) -> CreateTopicResultDto {
    run_with_timeout(broker, read_only, 2_000, request).await
}

fn puts(broker: &RecordingBroker) -> Vec<String> {
    broker
        .requests()
        .into_iter()
        .filter(|r| r.starts_with("PUT "))
        .collect()
}

fn failed_code(result: &CreateTopicResultDto) -> CreateTopicErrorCode {
    match result {
        CreateTopicResultDto::Failed { code, .. } => *code,
        other => panic!("expected failure, got {other:?}"),
    }
}

#[tokio::test]
async fn a_read_only_connection_creates_nothing_and_sends_nothing() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let result = run(&broker, true, &create("fresh", 0)).await;
    assert_eq!(failed_code(&result), CreateTopicErrorCode::ReadOnly);
    if let CreateTopicResultDto::Failed { message, .. } = result {
        assert_eq!(
            message,
            "This connection is read-only; the topic was not created."
        );
    }
    assert!(
        broker.requests().is_empty(),
        "Invariant 1 is enforced before any request"
    );
}

#[test]
fn invalid_names_are_rejected_before_any_request() {
    for name in [
        "",
        "a/b",
        "a b",
        "x-partition-3",
        "..",
        ".",
        "naïve",
        &"n".repeat(256),
    ] {
        assert!(
            validate_topic_name(name).is_err(),
            "{name:?} must be invalid"
        );
    }
    for name in [
        "orders",
        "orders.v1",
        "a=b:c",
        "my-partition-plan",
        "x-partition-",
        "UPPER_lower-1",
    ] {
        assert!(validate_topic_name(name).is_ok(), "{name:?} must be valid");
    }
}

#[tokio::test]
async fn invalid_input_never_reaches_the_broker() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    assert_eq!(
        failed_code(&run(&broker, false, &create("x-partition-3", 0)).await),
        CreateTopicErrorCode::InvalidName
    );
    let too_many = run(&broker, false, &create("fresh", MAX_CREATE_PARTITIONS + 1)).await;
    assert_eq!(
        failed_code(&too_many),
        CreateTopicErrorCode::InvalidPartitions
    );
    if let CreateTopicResultDto::Failed { message, .. } = too_many {
        assert_eq!(message, "Partitions must be between 0 and 256.");
    }
    assert!(broker.requests().is_empty());
}

#[tokio::test]
async fn an_existing_name_including_partitioned_metadata_is_already_exists_without_a_put() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    for (name, partitions) in [("orders", 0), ("orders", 4), ("events", 0), ("ghost", 2)] {
        let result = run(&broker, false, &create(name, partitions)).await;
        assert_eq!(
            failed_code(&result),
            CreateTopicErrorCode::AlreadyExists,
            "{name}"
        );
        if let CreateTopicResultDto::Failed { message, .. } = result {
            assert_eq!(message, "Already exists");
        }
    }
    assert!(puts(&broker).is_empty());
}

#[tokio::test]
async fn success_sends_exactly_one_put_of_the_right_shape() {
    let broker = RecordingBroker::canned(console_route(vec![
        (
            "PUT /admin/v2/persistent/public/p1/fresh",
            Reply::empty(204),
        ),
        (
            "PUT /admin/v2/persistent/public/p1/fresh256/partitions",
            Reply::empty(204),
        ),
    ]))
    .await;
    assert_eq!(
        run(&broker, false, &create("fresh", 0)).await,
        CreateTopicResultDto::Created {
            full_name: "persistent://public/p1/fresh".into(),
            partitioned: false,
            partitions: 0
        }
    );
    assert!(matches!(
        run(&broker, false, &create("fresh256", MAX_CREATE_PARTITIONS)).await,
        CreateTopicResultDto::Created {
            partitioned: true,
            partitions: 256,
            ..
        }
    ));
    assert_eq!(
        puts(&broker),
        [
            "PUT /admin/v2/persistent/public/p1/fresh",
            "PUT /admin/v2/persistent/public/p1/fresh256/partitions"
        ]
    );
}

#[tokio::test]
async fn a_409_race_is_already_exists_with_exactly_one_put() {
    let broker = RecordingBroker::canned(console_route(vec![(
        "PUT /admin/v2/persistent/public/p1/racy",
        Reply::json(409, r#"{"reason":"This topic already exists"}"#),
    )]))
    .await;
    assert_eq!(
        failed_code(&run(&broker, false, &create("racy", 0)).await),
        CreateTopicErrorCode::AlreadyExists
    );
    assert_eq!(puts(&broker).len(), 1, "never retried");
}

/// A 4xx is a definite refusal (Ruling B20): its own code, no follow-up read.
#[tokio::test]
async fn broker_refusals_map_to_one_named_code_each() {
    for (status, code, message) in [
        (412, CreateTopicErrorCode::InvalidName, "Invalid topic name"),
        (
            403,
            CreateTopicErrorCode::Forbidden,
            "The broker refused to create this topic (permission denied).",
        ),
        (
            401,
            CreateTopicErrorCode::Forbidden,
            "The broker did not accept this connection's credentials; the topic was not created.",
        ),
        (
            400,
            CreateTopicErrorCode::Transport,
            "The topic was not created: Invalid topic name",
        ),
    ] {
        let broker = RecordingBroker::canned(console_route(vec![(
            "PUT /admin/v2/persistent/public/p1/mapped",
            Reply::json(status, r#"{"reason":"Invalid topic name"}"#),
        )]))
        .await;
        assert_eq!(
            run(&broker, false, &create("mapped", 0)).await,
            CreateTopicResultDto::Failed {
                code,
                message: message.into()
            },
            "{status}"
        );
        let requests = broker.requests();
        assert_eq!(puts(&broker).len(), 1, "{status}: exactly one PUT");
        assert!(
            requests.last().unwrap().starts_with("PUT "),
            "{status}: a definite answer needs no follow-up read: {requests:?}"
        );
    }
}

#[test]
fn the_wire_shapes_are_pinned() {
    let created = CreateTopicResultDto::Created {
        full_name: "persistent://public/p1/fresh".into(),
        partitioned: true,
        partitions: 4,
    };
    assert_eq!(
        serde_json::to_value(&created).unwrap(),
        serde_json::json!({"outcome": "created", "fullName": "persistent://public/p1/fresh", "partitioned": true, "partitions": 4})
    );
    let failed = CreateTopicResultDto::Failed {
        code: CreateTopicErrorCode::OutcomeUnknown,
        message: "m".into(),
    };
    assert_eq!(
        serde_json::to_value(&failed).unwrap(),
        serde_json::json!({"outcome": "failed", "code": "outcomeUnknown", "message": "m"})
    );
    for (code, wire) in [
        (CreateTopicErrorCode::AlreadyExists, "alreadyExists"),
        (CreateTopicErrorCode::ReadOnly, "readOnly"),
        (CreateTopicErrorCode::Forbidden, "forbidden"),
        (CreateTopicErrorCode::InvalidName, "invalidName"),
        (CreateTopicErrorCode::InvalidPartitions, "invalidPartitions"),
        (CreateTopicErrorCode::Transport, "transport"),
        (CreateTopicErrorCode::OutcomeUnknown, "outcomeUnknown"),
    ] {
        assert_eq!(serde_json::to_value(code).unwrap(), wire);
    }
    let extra = serde_json::from_value::<CreateTopicRequestDto>(serde_json::json!({
        "tenant": "public", "namespace": "p1", "name": "x", "persistent": true, "partitions": 0, "retry": true
    }));
    assert!(extra.is_err(), "unknown request fields are refused");
}

#[tokio::test]
async fn the_create_dialog_policy_uses_only_non_loading_reads() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).unwrap();
    let policy = create_topic_policy_with(&admin, "public", "p1", Some(&v6b_settings())).await;
    assert_eq!(policy.status, ObserveStatus::Known);
    assert!(policy.value.unwrap().deletes);
    assert_eq!(
        broker.requests(),
        ["GET /admin/v2/namespaces/public/p1/inactiveTopicPolicies"]
    );
}
