//! The pump against a scripted feed and a page that reads, or does not.

use super::*;
use crate::broker::connection_extras::MaskRule;
use crate::broker::live::frames::StateError;
use crate::broker::live::queue::test_message;
use std::collections::VecDeque as Script;

/// Gives what it was given, then waits as a quiet topic does.
struct Scripted(Script<ReaderEvent>);

#[async_trait::async_trait]
impl LiveFeed for Scripted {
    async fn next(&mut self) -> Option<ReaderEvent> {
        match self.0.pop_front() {
            Some(event) => Some(event),
            None => std::future::pending().await,
        }
    }
}

fn limits() -> ReaderSettings {
    ReaderSettings {
        write_timeout_seconds: 1,
        ..ReaderSettings::default()
    }
}

fn standing() -> Recheck {
    Arc::new(|| Box::pin(async { Ok(()) }))
}

struct Run {
    pump: Pump,
    frames: mpsc::Receiver<Frame>,
    gone: CancellationToken,
    closing: CancellationToken,
    counts: Arc<Mutex<LiveCounts>>,
}

fn pump_with(events: Vec<ReaderEvent>, limits: ReaderSettings, recheck: Recheck) -> Run {
    let (out, frames) = mpsc::channel(2);
    let gone = CancellationToken::new();
    let closing = CancellationToken::new();
    let counts = Arc::new(Mutex::new(LiveCounts::default()));
    let pump = Pump::new(PumpInput {
        recheck,
        view: LiveView {
            text_registered: false,
            rules: vec![MaskRule::Exact {
                exact: "password".into(),
            }],
            max_message_bytes: 1024,
        },
        feed: Box::new(Scripted(events.into())),
        limits,
        out,
        gone: gone.clone(),
        closing: closing.clone(),
        request_id: "r-1".into(),
        published: counts.clone(),
        search: None,
    });
    Run {
        pump,
        frames,
        gone,
        closing,
        counts,
    }
}

fn message(entry: u64, body: &str) -> ReaderEvent {
    let mut message = test_message(entry, 0);
    message.bytes = body.as_bytes().to_vec();
    ReaderEvent::Message(message)
}

async fn next_of(frames: &mut mpsc::Receiver<Frame>, event: &str) -> serde_json::Value {
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(5), frames.recv())
            .await
            .expect("a frame in time")
            .expect("the session still writes");
        if frame.event == event {
            return serde_json::from_str(&frame.data).unwrap();
        }
    }
}

#[tokio::test]
async fn a_message_that_cannot_be_rendered_ends_the_session_and_is_not_counted_sent() {
    let mut run = pump_with(vec![message(1, "{}")], limits(), standing());
    run.pump.render = Arc::new(|_, _| panic!("this message does not render"));
    let task = tokio::spawn(run.pump.run());
    while run.frames.recv().await.is_some() {}
    assert_eq!(task.await.unwrap(), reader_stopped());
    let counts = *run.counts.lock().unwrap();
    assert_eq!((counts.received, counts.sent, counts.dropped), (1, 0, 1));
}

#[tokio::test]
async fn opened_comes_first_then_each_message_masked() {
    let mut run = pump_with(
        vec![message(1, r#"{"password":"canary","id":1}"#)],
        limits(),
        standing(),
    );
    let task = tokio::spawn(run.pump.run());
    let first = run.frames.recv().await.unwrap();
    assert_eq!(first.event, "opened");
    let opened: serde_json::Value = serde_json::from_str(&first.data).unwrap();
    assert_eq!(opened["request_id"], "r-1");
    assert_eq!(opened["operation_id"], "broker.topic.live");
    assert_eq!(opened["messages_per_second"], 200);
    assert_eq!(opened["bodies"], true);
    let shown = next_of(&mut run.frames, "message").await;
    assert_eq!(shown["body"]["text"], r#"{"password":"***","id":1}"#);
    assert!(!shown.to_string().contains("canary"));
    run.gone.cancel();
    assert_eq!(task.await.unwrap(), LiveEnd::ClientClosed);
}

#[tokio::test]
async fn quitting_and_a_page_that_went_end_it_by_their_names() {
    let run = pump_with(Vec::new(), limits(), standing());
    let task = tokio::spawn(run.pump.run());
    run.closing.cancel();
    assert_eq!(task.await.unwrap(), LiveEnd::ServerClosing);
    let run = pump_with(Vec::new(), limits(), standing());
    let frames = run.frames;
    let task = tokio::spawn(run.pump.run());
    drop(frames);
    assert_eq!(task.await.unwrap(), LiveEnd::ClientClosed);
}

#[tokio::test]
async fn a_changed_connection_ends_it_before_anything_goes_out() {
    let mut run = pump_with(
        vec![message(1, "{}")],
        limits(),
        Arc::new(|| Box::pin(async { Err(LiveEnd::ConnectionChanged) })),
    );
    assert_eq!(run.pump.run().await, LiveEnd::ConnectionChanged);
    assert!(run.frames.try_recv().is_err(), "not even opened");
}

#[tokio::test]
async fn a_page_that_stops_reading_loses_its_session_at_the_write_limit() {
    let run = pump_with(Vec::new(), limits(), standing());
    let started = Instant::now();
    // `frames` is held and never read: the session's frames wait for it.
    let end = run.pump.run().await;
    assert_eq!(end, LiveEnd::SlowClient);
    let took = started.elapsed();
    assert!(
        took >= Duration::from_secs(1) && took < Duration::from_secs(5),
        "{took:?}"
    );
    drop(run.frames);
}

#[tokio::test]
async fn the_session_ends_at_its_time_limit() {
    let mut run = pump_with(
        Vec::new(),
        ReaderSettings {
            max_session_seconds: 1,
            ..limits()
        },
        standing(),
    );
    let task = tokio::spawn(run.pump.run());
    let opened = next_of(&mut run.frames, "opened").await;
    assert!(opened["ends_at_ms"].as_u64().unwrap() <= now_unix_ms() + 1000);
    let reader = tokio::spawn(async move { while run.frames.recv().await.is_some() {} });
    assert_eq!(task.await.unwrap(), LiveEnd::DurationReached);
    reader.abort();
}

/// Under sustained overload the losses are summed: at most one gap per second, never one per message.
#[tokio::test]
async fn sustained_overload_sends_one_gap_per_second_not_one_per_message() {
    let flood: Vec<ReaderEvent> = (0..2000).map(|entry| message(entry, "{}")).collect();
    let mut run = pump_with(
        flood,
        ReaderSettings {
            queue_messages: 3,
            ..limits()
        },
        standing(),
    );
    let task = tokio::spawn(run.pump.run());
    let mut gaps = 0;
    let started = Instant::now();
    let stats = loop {
        let frame = tokio::time::timeout(Duration::from_secs(5), run.frames.recv()).await.expect("a frame in time").expect("the session still writes");
        if frame.event == "gap" {
            gaps += 1;
        }
        if frame.event == "stats" {
            let stats: serde_json::Value = serde_json::from_str(&frame.data).unwrap();
            if stats["received"] == 2000 {
                break stats;
            }
        }
    };
    let seconds = started.elapsed().as_secs() + 1;
    assert!(stats["dropped"].as_u64().unwrap() > 1000, "{stats}");
    assert!(gaps as u64 <= seconds + 1, "{gaps} gap frames in {seconds} s");
    run.gone.cancel();
    task.await.unwrap();
}

/// What the queue lost is said once, with how many, before what came after it.
#[tokio::test]
async fn a_full_queue_says_how_many_were_lost() {
    let flood: Vec<ReaderEvent> = (0..50).map(|entry| message(entry, "{}")).collect();
    let mut run = pump_with(
        flood,
        ReaderSettings {
            queue_messages: 3,
            ..limits()
        },
        standing(),
    );
    let task = tokio::spawn(run.pump.run());
    let gap = next_of(&mut run.frames, "gap").await;
    assert_eq!(gap["reason"], "QUEUE_FULL");
    assert!(gap["dropped"].as_u64().unwrap() > 0);
    assert_eq!(gap["topic"], serde_json::Value::Null);
    let stats = next_of(&mut run.frames, "stats").await;
    assert_eq!(stats["received"], 50);
    assert!(stats["dropped"].as_u64().unwrap() > 0);
    run.gone.cancel();
    task.await.unwrap();
}

#[tokio::test]
async fn a_gap_and_a_skipped_entry_are_said_and_counted() {
    let mut run = pump_with(
        vec![
            ReaderEvent::Gap {
                topic: "persistent://t/n/x-partition-0".into(),
                reason: StateError::Unavailable("lost".into()),
            },
            ReaderEvent::Skipped {
                topic: "persistent://t/n/x".into(),
                refusal: crate::broker::live::frames::EntryRefusal::UnknownCodec,
            },
        ],
        limits(),
        standing(),
    );
    let task = tokio::spawn(run.pump.run());
    let gap = next_of(&mut run.frames, "gap").await;
    assert_eq!(
        gap,
        serde_json::json!({"reason": "RECONNECTED", "topic": "persistent://t/n/x-partition-0", "dropped": 0, "class": "UNAVAILABLE"})
    );
    let skipped = next_of(&mut run.frames, "skipped").await;
    assert_eq!(skipped["reason"], "UNKNOWN_CODEC");
    let stats = next_of(&mut run.frames, "stats").await;
    assert_eq!(
        (stats["gaps"].as_u64(), stats["skipped"].as_u64()),
        (Some(1), Some(1))
    );
    run.gone.cancel();
    task.await.unwrap();
}

#[tokio::test]
async fn a_reader_that_ends_ends_the_session_with_its_kind() {
    let mut run = pump_with(
        vec![ReaderEvent::Ended(StateError::NotFound)],
        limits(),
        standing(),
    );
    let end = run.pump.run().await;
    assert_eq!(end, LiveEnd::ReaderEnded(StateError::NotFound));
    let (out, mut last) = mpsc::channel(2);
    see_out(end, out, &run.counts, None).await;
    let closing: serde_json::Value =
        serde_json::from_str(&last.recv().await.unwrap().data).unwrap();
    assert_eq!(closing["reason"], "READER_ENDED");
    assert_eq!(closing["class"], "NOT_FOUND");
    drop(run.frames.try_recv());
}

#[tokio::test]
async fn a_page_that_went_gets_no_last_word() {
    let counts = Mutex::new(LiveCounts::default());
    let (out, mut last) = mpsc::channel(2);
    see_out(LiveEnd::ClientClosed, out, &counts, None).await;
    assert!(last.recv().await.is_none());
}
