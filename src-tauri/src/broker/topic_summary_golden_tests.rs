//! Golden wire shapes for `TopicSummariesDto` (Plan 1a Task 9), declared as
//! a submodule of `topic_summary::tests` so `use super::*;` brings in its
//! fixture helpers. One golden per load-state family the UI must render:
//! available snapshot (loaded/idle/partitionsDeleted), a partial row whose
//! metrics are lower bounds, an unavailable snapshot (names only) and a
//! snapshot the caller did not request (names only, Ruling F1).

use super::*;
use crate::broker::wire_golden::assert_golden;

fn wire(dto: &TopicSummariesDto) -> serde_json::Value {
    serde_json::to_value(dto).unwrap()
}

#[test]
fn summaries_wire_shape_matches_the_golden_file() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    assert_golden("topic-summaries.wire.json", &wire(&dto));
}

#[test]
fn partial_summaries_wire_shape_matches_the_golden_file() {
    let mut snap = snapshot();
    let first = snap.topics["persistent://public/p1/events-partition-0"].clone();
    snap.topics
        .insert("persistent://public/p1/half-partition-0".into(), first);
    let dto = summarize(&lists(), Ok(&snap));
    assert_eq!(row(&dto, "half").load_state, TopicLoadState::Partial);
    assert_golden("topic-summaries-partial.wire.json", &wire(&dto));
}

#[test]
fn unavailable_summaries_wire_shape_matches_the_golden_file() {
    let error = BrokerError {
        code: BrokerErrorCode::NotSupportedHere,
        message: "broker-stats/topics is not served here".into(),
        retryable: false,
    };
    let dto = summarize(&lists(), Err(&error));
    assert_golden("topic-summaries-unavailable.wire.json", &wire(&dto));
}

#[test]
fn not_requested_summaries_wire_shape_matches_the_golden_file() {
    let dto = summarize_snapshot(&lists(), None);
    assert_golden("topic-summaries-not-requested.wire.json", &wire(&dto));
}
