//! A search: read one window of up to three topics, oldest first, and say which messages hold a
//! value a person typed and exactly what was covered. Its session is a live session with an end:
//! the pump, the frames and the last word are the live view's. The judging is `search`'s, and
//! this only gathers what it is handed.
//!
//! Readers only, one per partition, opened at the window's start and closed at its end: no
//! seek, no acknowledgement on anyone's cursor, no subscription that outlives the socket. The
//! value stays in this file's types, whose Debug does not show it, and in no frame, error or log.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Deserialize;
use tokio::sync::Semaphore;

use super::frames::{
    message_frame, Frame, LiveEnd, LiveFrame, LiveView, ProgressPartition, StateError,
};
use super::queue::LiveMessage;
use super::search::{
    plan_scan, search_classify, NotFound, PartitionScan, Position, ScanPlan, ScanTrack, SearchKind,
    SearchReport, SearchValue, SearchView,
};
use super::settings::SearchSettings;
use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use crate::broker::ports::{BrokerAdmin, TopicRef};

/// As the plan: a person names at most this many topics.
pub const MOST_TOPICS: usize = 3;
/// Past this a value is too big to be worth hunting for; only so a request cannot be huge.
const MOST_VALUE_BYTES: usize = 4096;
/// A search that has stopped reading has this long to get its matches to the page.
const DRAIN_LIMIT: Duration = Duration::from_secs(10);

/// What a person asks for. Debug leaves out the value.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SearchInput {
    pub connection_id: String,
    /// The topic session the topics were opened in (Invariant 9).
    pub session_id: String,
    pub topics: Vec<String>,
    pub from_ms: u64,
    pub to_ms: u64,
    pub kind: SearchKind,
    pub value: String,
}

impl std::fmt::Debug for SearchInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SearchInput")
            .field("connection_id", &self.connection_id)
            .field("topics", &self.topics)
            .field("kind", &self.kind)
            .finish_non_exhaustive()
    }
}

/// Every check that needs nothing but the request.
pub fn checked_search(input: &SearchInput, limits: &SearchSettings) -> Result<SearchValue, String> {
    if input.topics.is_empty() || input.topics.len() > MOST_TOPICS {
        return Err(format!("a search reads from 1 to {MOST_TOPICS} topics"));
    }
    let mut unique: Vec<&String> = input.topics.iter().collect();
    unique.sort();
    unique.dedup();
    if unique.len() != input.topics.len() {
        return Err("a topic is named twice".to_owned());
    }
    for topic in &input.topics {
        let parsed = super::commands::parse_topic(topic)?;
        if !parsed.persistent {
            return Err("a search reads what a topic stores: only a persistent topic".to_owned());
        }
    }
    let window = input.to_ms.checked_sub(input.from_ms);
    if window.is_none_or(|ms| ms > limits.max_window_seconds.saturating_mul(1000)) {
        return Err(format!(
            "a window ends after it starts and is at most {} seconds",
            limits.max_window_seconds
        ));
    }
    if input.value.chars().count() < limits.min_value_chars as usize
        || input.value.len() > MOST_VALUE_BYTES
    {
        return Err(format!(
            "a value is at least {} characters and at most {MOST_VALUE_BYTES} bytes",
            limits.min_value_chars
        ));
    }
    SearchValue::new(input.kind, input.value.clone())
        .ok_or_else(|| "this is not a value of the kind chosen".to_owned())
}

struct SearchState {
    tracks: HashMap<String, ScanTrack>,
    order: Vec<String>,
    found: u64,
    bytes_read: u64,
    /// A match never reached the page, or the partitions could not be shown unchanged.
    disturbed: bool,
    progress_said: u64,
}

/// What one read message came to.
pub struct SearchObserved {
    /// It waits for the page in the queue.
    pub keep: bool,
    /// This partition's Reader can close.
    pub finished: bool,
    /// The search stops here, and this says why.
    pub end: Option<LiveEnd>,
}

pub struct SearchSession {
    value: SearchValue,
    from_ms: u64,
    to_ms: u64,
    /// Each topic and how many partitions it had when the search opened (1: not partitioned).
    topics: Vec<(TopicRef, u64)>,
    limits: SearchSettings,
    search: SearchView,
    live: LiveView,
    state: Mutex<SearchState>,
    admin: Arc<dyn BrokerAdmin>,
    slots: Arc<Semaphore>,
}

impl SearchSession {
    fn stated(&self) -> std::sync::MutexGuard<'_, SearchState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn lifetime(&self) -> Duration {
        Duration::from_secs(self.limits.max_seconds)
    }

    pub fn drain_limit() -> Duration {
        DRAIN_LIMIT
    }

    pub fn all_finished(&self) -> bool {
        self.stated().tracks.values().all(ScanTrack::is_finished)
    }

    /// Counted, placed and matched. Off the page's pace: only a match waits for it.
    pub fn observe(&self, message: &LiveMessage) -> SearchObserved {
        let mut state = self.stated();
        state.bytes_read += message.held_bytes() as u64;
        let mut keep = false;
        let mut finished = true;
        if let Some(track) = state.tracks.get_mut(&message.topic) {
            if !track.is_finished() {
                let read = track.read(message);
                finished = read.finished;
                if read.in_range {
                    if (self.from_ms..=self.to_ms).contains(&message.publish_time_ms) {
                        let classified = search_classify(message, &self.value, &self.search);
                        if classified.body_not_scanned {
                            track.body_not_scanned();
                        }
                        keep = !classified.matches.is_empty();
                    } else {
                        track.outside_window();
                    }
                }
            }
        }
        state.found += u64::from(keep);
        let end = if state.tracks.values().all(ScanTrack::is_finished) {
            Some(LiveEnd::SearchCompleted)
        } else if state.found >= u64::from(self.limits.max_matches) {
            Some(LiveEnd::SearchMatchesCapped)
        } else if state.bytes_read >= self.limits.max_read_bytes {
            Some(LiveEnd::SearchBytesCapped)
        } else {
            None
        };
        SearchObserved {
            keep,
            finished,
            end,
        }
    }

    /// The message as this person may see it, with what it matched on. Off the async workers.
    pub fn render(&self, message: LiveMessage) -> Option<Frame> {
        if !self.stated().tracks.contains_key(&message.topic) {
            return None;
        }
        let evidence = search_classify(&message, &self.value, &self.search).matches;
        Some(
            LiveFrame::Found {
                evidence,
                message: Box::new(message_frame(message, &self.live)),
            }
            .encode(),
        )
    }

    /// Skipped: that partition is not proven read.
    pub fn skipped(&self, partition: &str) {
        if let Some(track) = self.stated().tracks.get_mut(partition) {
            track.skipped();
        }
    }

    /// Lost its place: that partition stops. Answers why the search ends now, if nothing is left.
    pub fn gap(&self, partition: &str) -> Option<LiveEnd> {
        let mut state = self.stated();
        if let Some(track) = state.tracks.get_mut(partition) {
            track.gap();
        }
        state
            .tracks
            .values()
            .all(ScanTrack::is_finished)
            .then_some(LiveEnd::SearchCompleted)
    }

    pub fn disturbed(&self) {
        self.stated().disturbed = true;
    }

    /// `None` when nothing has been read since it last said.
    pub fn progress(&self) -> Option<LiveFrame> {
        let mut state = self.stated();
        let scans: Vec<PartitionScan> = state
            .order
            .iter()
            .filter_map(|name| state.tracks.get(name))
            .map(|track| track.scan(false))
            .collect();
        let read: u64 = scans.iter().map(|scan| scan.read).sum();
        if read == state.progress_said {
            return None;
        }
        state.progress_said = read;
        Some(LiveFrame::SearchProgress {
            read,
            not_scanned: scans.iter().map(|scan| scan.not_scanned).sum(),
            bytes_read: state.bytes_read,
            partitions: scans
                .into_iter()
                .map(|scan| ProgressPartition {
                    topic: scan.topic,
                    read: scan.read,
                    last_read: scan.last_read,
                })
                .collect(),
        })
    }

    /// Growth reaches no open Reader, so it is asked at the end. A broker that does not answer
    /// leaves it unknown, and so not proven.
    pub async fn compare_partitions(&self) {
        for (topic, count) in &self.topics {
            let now = admin_call(&self.slots, self.limits.admin_timeout, async {
                partition_count(self.admin.as_ref(), topic).await
            })
            .await;
            if !now.is_ok_and(|now| now.max(1) == *count) {
                self.disturbed();
            }
        }
    }

    /// The end frame. After a changed connection nothing it read is said.
    pub fn report(&self, end: &LiveEnd) -> SearchReport {
        let state = self.stated();
        let access_changed = matches!(end, LiveEnd::ConnectionChanged);
        let partitions: Vec<PartitionScan> = if access_changed {
            Vec::new()
        } else {
            state
                .order
                .iter()
                .filter_map(|name| state.tracks.get(name))
                .map(|track| track.scan(state.disturbed))
                .collect()
        };
        let found = if access_changed { 0 } else { state.found };
        let judged = NotFound::new(partitions.clone());
        SearchReport {
            reason: end.code().to_owned(),
            from_ms: self.from_ms,
            to_ms: self.to_ms,
            found,
            read: partitions.iter().map(|scan| scan.read).sum(),
            not_scanned: partitions.iter().map(|scan| scan.not_scanned).sum(),
            bytes_read: if access_changed { 0 } else { state.bytes_read },
            finding: judged.finding,
            not_found_words: (found == 0 && !access_changed).then(|| judged.words()),
            partitions,
        }
    }
}

/// A broker's refusal as a reader's, keeping only its kind.
pub fn state_of(error: BrokerError) -> StateError {
    match error.code {
        BrokerErrorCode::NotFound => StateError::NotFound,
        BrokerErrorCode::AuthenticationFailed | BrokerErrorCode::Forbidden => {
            StateError::Refused("the broker refused the read credential".to_owned())
        }
        BrokerErrorCode::ReadOnlyBlocked | BrokerErrorCode::NotSupportedHere => {
            StateError::Refused(error.message)
        }
        _ => StateError::Unavailable("the broker did not answer".to_owned()),
    }
}

/// One Admin read under the search's slots and limit.
pub async fn admin_call<T>(
    slots: &Semaphore,
    limit: Duration,
    call: impl std::future::Future<Output = Result<T, StateError>>,
) -> Result<T, StateError> {
    let late = || StateError::Unavailable("the broker did not answer in time".to_owned());
    tokio::time::timeout(limit, async {
        let _slot = slots.acquire().await.map_err(|_| late())?;
        call.await
    })
    .await
    .unwrap_or_else(|_| Err(late()))
}

/// How many partitions a persistent topic has: 0 when it is not partitioned.
pub async fn partition_count(admin: &dyn BrokerAdmin, topic: &TopicRef) -> Result<u64, StateError> {
    let metadata = admin
        .get_topic_partition_metadata(topic)
        .await
        .map_err(state_of)?;
    metadata
        .get("partitions")
        .and_then(serde_json::Value::as_u64)
        .ok_or_else(|| StateError::Unavailable("the partition count is missing".to_owned()))
}

async fn position(
    call: impl std::future::Future<Output = Result<serde_json::Value, BrokerError>>,
) -> Result<Position, StateError> {
    let id = call.await.map_err(state_of)?;
    Position::of_message_id(&id)
        .ok_or_else(|| StateError::Unavailable("the broker named no message id".to_owned()))
}

/// What a partition's reading rests on, or why there is none. An Admin read that fails leaves
/// that partition not proven; the others go on.
pub async fn plan_partition(
    admin: &dyn BrokerAdmin,
    slots: &Semaphore,
    limit: Duration,
    partition: &TopicRef,
    from_ms: u64,
    to_ms: u64,
) -> Result<ScanPlan, StateError> {
    // The end before the times: a message written meanwhile stays out of a range already stated.
    let last = admin_call(slots, limit, position(admin.get_last_message_id(partition))).await?;
    if last.entry_id.is_none() {
        return Ok(ScanPlan::Nothing);
    }
    let start = admin_call(
        slots,
        limit,
        position(admin.get_message_id_by_timestamp(partition, from_ms)),
    )
    .await?;
    let after = admin_call(
        slots,
        limit,
        position(admin.get_message_id_by_timestamp(partition, to_ms.saturating_add(1))),
    )
    .await?;
    Ok(plan_scan(last, start, after))
}

/// Everything a search needs once its partitions are planned and its Readers asked for.
pub struct SearchParts {
    pub value: SearchValue,
    pub from_ms: u64,
    pub to_ms: u64,
    pub topics: Vec<(TopicRef, u64)>,
    pub limits: SearchSettings,
    pub view: LiveView,
    pub tracks: Vec<ScanTrack>,
    pub order: Vec<String>,
    pub admin: Arc<dyn BrokerAdmin>,
    pub slots: Arc<Semaphore>,
}

impl SearchSession {
    pub fn new(parts: SearchParts) -> Self {
        let SearchParts {
            value,
            from_ms,
            to_ms,
            topics,
            limits,
            view,
            tracks,
            order,
            admin,
            slots,
        } = parts;
        Self {
            value,
            from_ms,
            to_ms,
            topics,
            limits,
            search: SearchView {
                text_registered: view.text_registered,
                rules: view.rules.clone(),
                max_message_bytes: view.max_message_bytes,
            },
            live: view,
            state: Mutex::new(SearchState {
                tracks: tracks
                    .into_iter()
                    .map(|track| (track.topic().to_owned(), track))
                    .collect(),
                order,
                found: 0,
                bytes_read: 0,
                disturbed: false,
                progress_said: 0,
            }),
            admin,
            slots,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::broker::live::search::ScanEnd;

    fn input(topics: &[&str], value: &str) -> SearchInput {
        SearchInput {
            connection_id: "c".into(),
            session_id: "s".into(),
            topics: topics.iter().map(|t| (*t).to_owned()).collect(),
            from_ms: 1,
            to_ms: 2,
            kind: SearchKind::BusinessId,
            value: value.to_owned(),
        }
    }

    #[test]
    fn a_request_s_debug_never_shows_its_value() {
        let asked = input(&["persistent://t/ns/x"], "CANARY-value");
        assert!(!format!("{asked:?}").contains("CANARY"));
    }

    #[test]
    fn one_to_three_different_persistent_topics_a_window_and_a_value() {
        let limits = SearchSettings::default();
        let ok = |asked: SearchInput| checked_search(&asked, &limits);
        assert!(ok(input(&["persistent://t/ns/x"], "ord-42")).is_ok());
        assert!(ok(input(&[], "ord-42")).is_err());
        assert!(ok(input(
            &[
                "persistent://t/n/a",
                "persistent://t/n/b",
                "persistent://t/n/c",
                "persistent://t/n/d"
            ],
            "ord-42"
        ))
        .is_err());
        assert!(ok(input(
            &["persistent://t/n/a", "persistent://t/n/a"],
            "ord-42"
        ))
        .is_err());
        assert!(ok(input(&["non-persistent://t/n/a"], "ord-42")).is_err());
        assert!(
            ok(input(&["persistent://t/n/a"], "abc")).is_err(),
            "shorter than four"
        );
        assert!(ok(input(&["persistent://t/n/a"], &"x".repeat(4097))).is_err());
        let mut backwards = input(&["persistent://t/n/a"], "ord-42");
        backwards.from_ms = 5;
        assert!(ok(backwards).is_err());
        let mut long = input(&["persistent://t/n/a"], "ord-42");
        long.to_ms = 1 + 86_400_001;
        assert!(ok(long).is_err());
        let mut trace = input(&["persistent://t/n/a"], "not-a-trace");
        trace.kind = SearchKind::Traceparent;
        assert!(ok(trace).is_err());
    }

    #[test]
    fn a_reader_starts_where_the_broker_named() {
        let track = ScanTrack::new(
            "t".to_owned(),
            ScanPlan::Read {
                start: Position::new(4, 5),
                end: ScanEnd::Through(Position::new(4, 9)),
            },
        );
        assert_eq!(track.reader_start(), Some(Position::new(4, 5)));
        let nothing = ScanTrack::new("t".to_owned(), ScanPlan::Nothing);
        assert_eq!(nothing.reader_start(), None);
    }

    #[test]
    fn a_message_id_reads_as_a_position_and_minus_one_as_before_the_first() {
        let read = |text: &str| Position::of_message_id(&serde_json::from_str(text).unwrap());
        assert_eq!(
            read(r#"{"ledgerId":12,"entryId":4,"partitionIndex":-1}"#),
            Some(Position::new(12, 4))
        );
        assert_eq!(
            read(r#"{"ledgerId":10,"entryId":-1}"#),
            Some(Position {
                ledger_id: 10,
                entry_id: None
            })
        );
        assert_eq!(read(r#"{"ledgerId":10}"#), None);
    }
}
