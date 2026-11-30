//! A search's judgement: does one read message match the value a person typed, on what
//! evidence, and what may be said when nothing did. Pure: no I/O, no clock.
//!
//! A hit is what the person could have read anyway: only the masked view the live view shows is
//! compared, with the same work on a hit or a miss, so a search cannot be used to guess a masked
//! value, by its answer or by its time. Whether a body counts as not scanned never looks at the
//! value: a count that moved only on a hidden hit would answer the same guess.
//!
//! The range is pure too: [`plan_scan`] turns what the broker answered into where a Reader starts
//! and stops, and [`ScanTrack`] says what was really covered.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;

use super::frames::{render_body, Rendered};
use super::queue::LiveMessage;
use crate::broker::commands::{text_is_clear, MASKED};
use crate::broker::connection_extras::MaskRule;

/// A body larger than this is not scanned.
pub const MAX_SCANNED_BODY_BYTES: usize = 256 * 1024;
/// A shorter value a person filled is too likely to occur by chance in a body.
pub const MIN_PERSON_BODY_CHARS: usize = 16;
const TRACEPARENT: &str = "traceparent";

/// A place in a ledger. `entry_id` `None` is Pulsar's `-1`, before the ledger's first entry,
/// and sorts first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct Position {
    pub ledger_id: u64,
    pub entry_id: Option<u64>,
}

impl Position {
    pub fn new(ledger_id: u64, entry_id: u64) -> Self {
        Self {
            ledger_id,
            entry_id: Some(entry_id),
        }
    }

    /// `{"ledgerId": 12, "entryId": 4}` as `lastMessageId` and `messageid/{time}` answer; entry
    /// `-1` is before the ledger's first entry.
    pub fn of_message_id(id: &Value) -> Option<Self> {
        let ledger_id = id.get("ledgerId")?.as_u64()?;
        let entry = id.get("entryId")?.as_i64()?;
        Some(Self {
            ledger_id,
            entry_id: match entry {
                -1 => None,
                entry => Some(u64::try_from(entry).ok()?),
            },
        })
    }
}

/// Whether `next` is the very next thing a Reader reads after `last`: the next member of the
/// same batch, or the first of the next entry of the same ledger once the last was read whole.
/// A new ledger never counts: ledger ids skip numbers, so a trim would look the same.
pub fn read_follows(
    last: Option<(u64, u64, i32)>,
    last_entry_whole: bool,
    opening: Option<Position>,
    next: (u64, u64, i32),
) -> bool {
    let (ledger, entry, index) = next;
    match last {
        Some((last_ledger, last_entry, last_index))
            if (last_ledger, last_entry) == (ledger, entry) =>
        {
            last_index >= 0 && index == last_index + 1
        }
        Some((last_ledger, last_entry, _)) => {
            last_entry_whole && last_ledger == ledger && entry == last_entry + 1 && index <= 0
        }
        None => opening.is_some_and(|opening| {
            opening.ledger_id == ledger
                && entry == opening.entry_id.map_or(0, |at| at + 1)
                && index <= 0
        }),
    }
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}

/// `00-<trace>-<span>-<flags>`, lower-case hex, neither id all zeros.
pub fn valid_traceparent(value: &str) -> bool {
    let parts: Vec<&str> = value.split('-').collect();
    let hex = |part: &str, len: usize| {
        part.len() == len
            && part
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    };
    let not_zero = |part: &str| part.bytes().any(|b| b != b'0');
    matches!(parts[..], [version, trace, span, flags]
        if version == "00" && hex(trace, 32) && hex(span, 16) && hex(flags, 2)
            && not_zero(trace) && not_zero(span))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SearchKind {
    BusinessId,
    RequestId,
    /// Also matches another span of the same trace.
    Traceparent,
}

/// The value a person typed. Not `Serialize`, and Debug shows only its kind, so it cannot reach
/// a frame or a log by accident.
pub struct SearchValue {
    kind: SearchKind,
    value: String,
}

impl fmt::Debug for SearchValue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SearchValue")
            .field("kind", &self.kind)
            .finish_non_exhaustive()
    }
}

impl SearchValue {
    /// `None` for an empty value, or a traceparent that is not one.
    pub fn new(kind: SearchKind, value: String) -> Option<Self> {
        let valid =
            !value.is_empty() && (kind != SearchKind::Traceparent || valid_traceparent(&value));
        valid.then_some(Self { kind, value })
    }

    fn same_trace(&self, traceparent: &str) -> bool {
        self.kind == SearchKind::Traceparent
            && valid_traceparent(traceparent)
            && self.value.split('-').nth(1) == traceparent.split('-').nth(1)
    }
}

/// What this person may see, as the live view's `LiveView`.
#[derive(Debug, Clone)]
pub struct SearchView {
    pub text_registered: bool,
    pub rules: Vec<MaskRule>,
    pub max_message_bytes: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SearchBasis {
    PropertyExact,
    KeyExact,
    /// A value of at least [`MIN_PERSON_BODY_CHARS`] characters occurs in the body.
    BodyContains,
    /// A shorter value equals one JSON string or number.
    JsonLeafExact,
    /// Same trace, not the same request.
    SameTrace,
}

/// One basis for one message. Holds no value: `property` is a name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SearchMatch {
    pub topic: String,
    pub ledger_id: u64,
    pub entry_id: u64,
    pub batch_index: Option<i32>,
    pub basis: SearchBasis,
    pub property: Option<String>,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchClassified {
    /// At most one per basis.
    pub matches: Vec<SearchMatch>,
    /// Count it in `not_scanned`. Depends on the message and the view, never on the value.
    pub body_not_scanned: bool,
}

/// What one body came to, on the view the person may see and nothing else: every body in reach is
/// parsed and masked whatever the value, and only then compared, so neither the answer nor the
/// time it took can say what a masked field holds. Over many messages a difference in time adds up.
fn scan_body(message: &LiveMessage, value: &str, view: &SearchView) -> (bool, Option<SearchBasis>) {
    // Nothing in an empty body to miss.
    if message.bytes.is_empty() {
        return (false, None);
    }
    if message.opaque.is_some() || message.bytes.len() > MAX_SCANNED_BODY_BYTES {
        return (true, None);
    }
    #[cfg(test)]
    MASKINGS.with(|count| count.set(count.get() + 1));
    let long = value.chars().count() >= MIN_PERSON_BODY_CHARS;
    // The mask's own `***` would equal this value whatever the field really held.
    let comparable = !value.contains(MASKED);
    match render_body(&message.bytes, &view.rules) {
        Rendered::Json(masked, text) => {
            let basis = if long {
                contains(text.as_bytes(), value.as_bytes()).then_some(SearchBasis::BodyContains)
            } else {
                leaf_equals(&masked, value).then_some(SearchBasis::JsonLeafExact)
            };
            (false, basis.filter(|_| comparable))
        }
        Rendered::Opaque => {
            let shown = std::str::from_utf8(&message.bytes)
                .ok()
                .filter(|text| view.text_registered && text_is_clear(text, &view.rules));
            let Some(text) = shown else {
                return (true, None);
            };
            // Text has no leaves.
            let hit = long && comparable && contains(text.as_bytes(), value.as_bytes());
            (false, hit.then_some(SearchBasis::BodyContains))
        }
    }
}

#[cfg(test)]
thread_local! {
    /// How many bodies went through the mask here, so a test can hold the work to be the same.
    static MASKINGS: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

/// Iterative, as the mask is.
fn leaf_equals(document: &Value, value: &str) -> bool {
    let mut pending = vec![document];
    while let Some(current) = pending.pop() {
        match current {
            Value::Object(map) => pending.extend(map.values()),
            Value::Array(items) => pending.extend(items),
            Value::String(text) if text == value => return true,
            Value::Number(number) if number.to_string() == value => return true,
            _ => {}
        }
    }
    false
}

/// Matches one read message against the value, as this person may see it.
pub fn search_classify(
    message: &LiveMessage,
    value: &SearchValue,
    view: &SearchView,
) -> SearchClassified {
    // The same sum the live view withholds a message by.
    if message.held_bytes() > view.max_message_bytes {
        return SearchClassified {
            matches: Vec::new(),
            body_not_scanned: true,
        };
    }
    let batch_index = message.batch_index.filter(|index| *index >= 0);
    let mut matches: Vec<SearchMatch> = Vec::new();
    let mut found = |basis, property: Option<&str>| {
        if matches.iter().all(|known| known.basis != basis) {
            matches.push(SearchMatch {
                topic: message.topic.clone(),
                ledger_id: message.ledger_id,
                entry_id: message.entry_id,
                batch_index,
                basis,
                property: property.map(str::to_owned),
                size: message.bytes.len() as u64,
            });
        }
    };

    for (name, property) in &message.properties {
        if view.rules.iter().any(|rule| rule.matches(name)) {
            continue;
        }
        if name.eq_ignore_ascii_case(TRACEPARENT) && value.same_trace(property) {
            found(SearchBasis::SameTrace, Some(name));
        } else if *property == value.value {
            found(SearchBasis::PropertyExact, Some(name));
        }
    }
    if message.key.as_deref() == Some(value.value.as_str()) {
        found(SearchBasis::KeyExact, None);
    }

    let (body_not_scanned, basis) = scan_body(message, &value.value, view);
    if let Some(basis) = basis {
        found(basis, None);
    }
    SearchClassified {
        matches,
        body_not_scanned,
    }
}

/// Where one partition's scan stops, as positions a broker named.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScanEnd {
    /// Up to and including this, the last entry there was when it opened.
    Through(Position),
    /// Up to this, the first entry written after the window.
    Before(Position),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScanPlan {
    /// Nothing written in the window as far as the broker can say: no Reader opens.
    Nothing,
    Read {
        start: Position,
        end: ScanEnd,
    },
}

/// `last` is `lastMessageId`; `start` and `after` are `messageid` at the window's first
/// millisecond and the one after its last. Measured on 4.2.4: empty is entry `-1` in `last`
/// whatever `start` says, and past the end `messageid` answers a place that does not exist yet.
/// Handing that to a Reader re-reads everything, so it never gets there.
pub fn plan_scan(last: Position, start: Position, after: Position) -> ScanPlan {
    if last.entry_id.is_none() || start > last || after <= start {
        return ScanPlan::Nothing;
    }
    let end = if after > last {
        ScanEnd::Through(last)
    } else {
        ScanEnd::Before(after)
    };
    ScanPlan::Read { start, end }
}

/// Why one partition stopped being read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ScanStop {
    ReachedEnd,
    NothingInWindow,
    /// A position could not be read from the broker, so no Reader opened.
    PositionUnknown,
    /// The broker refused the Reader, also on the second try.
    NotOpened,
    /// A gap: what follows may be missing, so it stops here.
    Gap,
    /// The search stopped first, at a limit, a changed connection or the page going.
    Stopped,
}

/// What one partition's scan really covered. Holds no value and no body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PartitionScan {
    pub topic: String,
    /// The range asked for, as the broker named it. `None`: there was none to ask for.
    pub start: Option<Position>,
    pub end: Option<Position>,
    pub first_read: Option<Position>,
    pub last_read: Option<Position>,
    pub first_publish_ms: Option<u64>,
    pub last_publish_ms: Option<u64>,
    pub read: u64,
    pub not_scanned: u64,
    /// Read in the range with a producer's time outside the window: never a match.
    pub outside_window: u64,
    pub stop: ScanStop,
    /// True only when the whole range is proven read.
    pub read_proven: bool,
}

/// What a message read by [`ScanTrack`] means for its partition.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScanRead {
    /// Inside the range: it may be matched.
    pub in_range: bool,
    /// Nothing further is needed from this partition.
    pub finished: bool,
}

/// One partition's read as it goes. Trimming loses messages silently (80 sent, 24 read, no
/// gap), so "read whole" is earned only by the first read being the asked start and every
/// later position following the one before.
#[derive(Debug, Clone)]
pub struct ScanTrack {
    topic: String,
    start: Option<Position>,
    end: Option<ScanEnd>,
    stop: Option<ScanStop>,
    first_read: Option<Position>,
    last_read: Option<Position>,
    first_publish_ms: Option<u64>,
    last_publish_ms: Option<u64>,
    last_place: Option<(u64, u64, i32)>,
    last_entry_whole: bool,
    started_on_start: bool,
    continuous: bool,
    skipped: u64,
    read: u64,
    not_scanned: u64,
    outside_window: u64,
}

impl ScanTrack {
    pub fn new(topic: String, plan: ScanPlan) -> Self {
        let (start, end, stop) = match plan {
            ScanPlan::Nothing => (None, None, Some(ScanStop::NothingInWindow)),
            ScanPlan::Read { start, end } => (Some(start), Some(end), None),
        };
        Self {
            topic,
            start,
            end,
            stop,
            first_read: None,
            last_read: None,
            first_publish_ms: None,
            last_publish_ms: None,
            last_place: None,
            last_entry_whole: false,
            started_on_start: false,
            continuous: true,
            skipped: 0,
            read: 0,
            not_scanned: 0,
            outside_window: 0,
        }
    }

    /// A partition that was never read.
    pub fn not_read(topic: String, stop: ScanStop) -> Self {
        let mut track = Self::new(topic, ScanPlan::Nothing);
        track.stop = Some(stop);
        track
    }

    pub fn topic(&self) -> &str {
        &self.topic
    }

    pub fn is_finished(&self) -> bool {
        self.stop.is_some()
    }

    /// Where a Reader starts. `None`: no Reader.
    pub fn reader_start(&self) -> Option<Position> {
        self.start.filter(|_| self.stop.is_none())
    }

    /// Takes a message's place. One read past the end says so and is not counted as read.
    pub fn read(&mut self, message: &LiveMessage) -> ScanRead {
        let index = message.batch_index.unwrap_or(-1);
        let place = (message.ledger_id, message.entry_id, index);
        let at = Position::new(message.ledger_id, message.entry_id);
        if self.last_place.is_none() {
            self.started_on_start = self.start == Some(at) && index <= 0;
        } else {
            self.continuous &= read_follows(self.last_place, self.last_entry_whole, None, place);
        }
        self.last_place = Some(place);
        self.last_entry_whole = u32::try_from(index).map_or(true, |i| i + 1 >= message.batch_size);
        let past = match self.end {
            Some(ScanEnd::Through(last)) => at > last,
            Some(ScanEnd::Before(after)) => at >= after,
            None => true,
        };
        if past {
            self.stop.get_or_insert(ScanStop::ReachedEnd);
            return ScanRead {
                in_range: false,
                finished: true,
            };
        }
        self.read += 1;
        self.first_read.get_or_insert(at);
        self.last_read = Some(at);
        self.first_publish_ms.get_or_insert(message.publish_time_ms);
        self.last_publish_ms = Some(message.publish_time_ms);
        let finished =
            self.last_entry_whole && matches!(self.end, Some(ScanEnd::Through(last)) if at == last);
        if finished {
            self.stop.get_or_insert(ScanStop::ReachedEnd);
        }
        ScanRead {
            in_range: true,
            finished,
        }
    }

    pub fn outside_window(&mut self) {
        self.outside_window += 1;
    }

    pub fn body_not_scanned(&mut self) {
        self.not_scanned += 1;
    }

    pub fn skipped(&mut self) {
        self.skipped += 1;
    }

    pub fn gap(&mut self) {
        self.stop = Some(ScanStop::Gap);
    }

    /// `disturbed`: the queue lost a match, or the topic's partitions changed under the search.
    pub fn scan(&self, disturbed: bool) -> PartitionScan {
        let stop = self.stop.unwrap_or(ScanStop::Stopped);
        let read_whole = stop == ScanStop::ReachedEnd
            && self.started_on_start
            && self.continuous
            && self.skipped == 0;
        PartitionScan {
            topic: self.topic.clone(),
            start: self.start,
            end: self.end.map(|end| match end {
                ScanEnd::Through(at) | ScanEnd::Before(at) => at,
            }),
            first_read: self.first_read,
            last_read: self.last_read,
            first_publish_ms: self.first_publish_ms,
            last_publish_ms: self.last_publish_ms,
            read: self.read,
            not_scanned: self.not_scanned,
            outside_window: self.outside_window,
            stop,
            read_proven: !disturbed && (read_whole || stop == ScanStop::NothingInWindow),
        }
    }
}

/// A search's last frame: the range stands whatever was found. No value, no body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SearchReport {
    pub reason: String,
    pub from_ms: u64,
    pub to_ms: u64,
    pub found: u64,
    pub read: u64,
    pub not_scanned: u64,
    pub bytes_read: u64,
    pub finding: NotFoundFinding,
    pub partitions: Vec<PartitionScan>,
    /// What may be said when nothing was found.
    pub not_found_words: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum NotFoundFinding {
    /// Wins over the other two.
    NotProven,
    ReadPartial,
    ReadAllScanned,
}

/// What may be said when nothing matched. Never that the message does not exist.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NotFound {
    pub finding: NotFoundFinding,
    pub partitions: Vec<PartitionScan>,
}

impl NotFound {
    /// Every partition has to be proven read; no partitions prove nothing.
    pub fn new(partitions: Vec<PartitionScan>) -> Self {
        let proven = !partitions.is_empty() && partitions.iter().all(|p| p.read_proven);
        let finding = if !proven {
            NotFoundFinding::NotProven
        } else if partitions.iter().any(|p| p.not_scanned > 0) {
            NotFoundFinding::ReadPartial
        } else {
            NotFoundFinding::ReadAllScanned
        };
        Self {
            finding,
            partitions,
        }
    }

    pub fn words(&self) -> String {
        let mut words = String::new();
        if self.finding == NotFoundFinding::NotProven {
            words.push_str("Not proven read in full. ");
        }
        for scan in &self.partitions {
            let place = |at: Option<Position>| {
                at.map_or("nothing".to_owned(), |at| {
                    format!("{}:{}", at.ledger_id, at.entry_id.unwrap_or_default())
                })
            };
            words.push_str(&format!(
                "{}: read {} to {}, {} messages, {} bodies not scanned. ",
                scan.topic,
                place(scan.first_read),
                place(scan.last_read),
                scan.read,
                scan.not_scanned,
            ));
        }
        words.push_str("None seen; outside this range is not known.");
        words
    }
}

#[cfg(test)]
#[path = "search_tests.rs"]
mod tests;
