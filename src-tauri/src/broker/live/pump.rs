//! One session's task: takes what the Reader gives, keeps it under the queue's caps, writes to
//! the page at the pace, and reads the connection again to know it may go on.
//!
//! The channel to the page holds two frames, and a write needs both places free, so the last
//! place is always there for the closing frame. The page reads at its own speed (`sessions::
//! forward`), so a slow page shows up here as a write that does not finish; reading from the
//! broker carries on, and the queue loses the oldest rather than growing. A page stuck past the
//! write limit loses its session: this task ends, which frees the Reader and the place.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures::future::BoxFuture;
use tokio::sync::mpsc;
use tokio::time::{interval, sleep_until, Interval, MissedTickBehavior};
use tokio_util::sync::CancellationToken;

use super::frames::{message_frame, state_class, Frame, LiveCounts, LiveEnd, LiveFrame, LiveView};
use super::queue::{LiveMessage, LivePace, LiveQueue};
use super::reader::{LiveFeed, ReaderEvent};
use super::search_run::SearchSession;
use super::settings::ReaderSettings;

/// Gaps and skipped entries waiting for a slow page; the counts in `stats` keep the total.
const MAX_NOTICES: usize = 64;

/// Whether the connection the session opened under still stands.
pub type Recheck = Arc<dyn Fn() -> BoxFuture<'static, Result<(), LiveEnd>> + Send + Sync>;

/// How a message becomes what the page reads. Off the async workers: it masks a body.
type Render = Arc<dyn Fn(LiveMessage, &LiveView) -> Option<Frame> + Send + Sync>;

pub fn now_unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as u64)
}

fn tokio_at(at: Instant) -> tokio::time::Instant {
    tokio::time::Instant::from_std(at)
}

async fn sleep_until_some(at: Option<Instant>) {
    if let Some(at) = at {
        sleep_until(tokio_at(at)).await;
    }
}

fn ticking(every: Duration) -> Interval {
    let mut ticks = interval(every);
    // A session busy elsewhere asks once when it gets back, not as many times as it missed.
    ticks.set_missed_tick_behavior(MissedTickBehavior::Delay);
    ticks
}

struct Ticks {
    recheck: Interval,
    heartbeat: Interval,
    stats: Interval,
}

/// One thing that happened; `next_step` only waits, and `apply` only acts.
enum Step {
    End(LiveEnd),
    /// `ends_at` came.
    TimeUp,
    Event(Option<ReaderEvent>),
    Writable,
    Recheck,
    Heartbeat,
    Stats,
    PaceOver,
}

/// What a search's feed becomes when it stops reading: its Readers are gone.
struct NoFeed;

#[async_trait::async_trait]
impl LiveFeed for NoFeed {
    async fn next(&mut self) -> Option<ReaderEvent> {
        std::future::pending().await
    }
}

/// At most one QUEUE_FULL gap frame per this long (the stats interval); the losses in between are summed.
const GAP_EVERY: Duration = Duration::from_secs(1);

pub struct Pump {
    recheck: Recheck,
    view: Arc<LiveView>,
    /// A field so a test can make it fail.
    render: Render,
    feed: Box<dyn LiveFeed>,
    out: mpsc::Sender<Frame>,
    /// The page stopped, left or closed.
    gone: CancellationToken,
    /// The app is quitting.
    closing: CancellationToken,
    queue: LiveQueue,
    pace: LivePace,
    notices: VecDeque<Frame>,
    heartbeat_due: bool,
    stats_due: bool,
    /// A frame has been ready and unwritten since then.
    stalled_since: Option<Instant>,
    ends_at: Instant,
    write_limit: Duration,
    counts: LiveCounts,
    counted_last_second: (u64, u64),
    /// When the last QUEUE_FULL gap went out: under sustained overload losses are summed, one gap per second.
    last_gap: Option<Instant>,
    /// Popped from the queue and never shown.
    lost: u64,
    /// `counts` as of the last finished step, for the owner.
    published: Arc<Mutex<LiveCounts>>,
    ticks: Ticks,
    search: Option<Arc<SearchSession>>,
    /// Set once a search has stopped reading: what is left goes out, then it ends with this.
    search_end: Option<LiveEnd>,
}

pub struct PumpInput {
    pub recheck: Recheck,
    pub view: LiveView,
    pub feed: Box<dyn LiveFeed>,
    pub limits: ReaderSettings,
    pub out: mpsc::Sender<Frame>,
    pub gone: CancellationToken,
    pub closing: CancellationToken,
    pub request_id: String,
    pub published: Arc<Mutex<LiveCounts>>,
    pub search: Option<Arc<SearchSession>>,
}

/// The console's operation ids, said on the `opened` frame (`BrokerOperation::TopicLive` / `SearchOpen`).
pub const LIVE_OPERATION: &str = "broker.topic.live";
pub const SEARCH_OPERATION: &str = "broker.search.open";

impl Pump {
    pub fn new(input: PumpInput) -> Self {
        let PumpInput {
            recheck,
            view,
            feed,
            limits,
            out,
            gone,
            closing,
            request_id,
            published,
            search,
        } = input;
        let started = Instant::now();
        let lifetime = match &search {
            Some(search) => search.lifetime(),
            None => Duration::from_secs(limits.max_session_seconds),
        };
        let render: Render = match &search {
            Some(search) => {
                let search = search.clone();
                Arc::new(move |message, _| search.render(message))
            }
            None => Arc::new(|message, view| Some(message_frame(message, view).encode())),
        };
        let first = LiveFrame::Opened {
            request_id,
            operation_id: match &search {
                Some(_) => SEARCH_OPERATION,
                None => LIVE_OPERATION,
            },
            bodies: true,
            ends_at_ms: now_unix_ms().saturating_add(lifetime.as_millis() as u64),
            messages_per_second: limits.messages_per_second,
        };
        Self {
            recheck,
            view: Arc::new(view),
            render,
            feed,
            out,
            gone,
            closing,
            queue: LiveQueue::new(limits.queue_messages, limits.queue_bytes),
            pace: LivePace::new(limits.messages_per_second),
            notices: VecDeque::from([first.encode()]),
            heartbeat_due: false,
            stats_due: false,
            stalled_since: None,
            ends_at: started + lifetime,
            write_limit: Duration::from_secs(limits.write_timeout_seconds),
            counts: LiveCounts::default(),
            counted_last_second: (0, 0),
            last_gap: None,
            lost: 0,
            published,
            ticks: Ticks {
                recheck: ticking(Duration::from_secs(limits.recheck_seconds)),
                heartbeat: ticking(Duration::from_secs(limits.heartbeat_seconds)),
                stats: ticking(Duration::from_secs(1)),
            },
            search,
            search_end: None,
        }
    }

    /// Says why it stopped; anything else is for the owner.
    pub async fn run(mut self) -> LiveEnd {
        // The connection can change while the Reader opens: it is read again before anything goes out.
        if let Err(end) = (self.recheck)().await {
            return end;
        }
        // The first tick of an interval is at once: that check has just run.
        self.ticks.recheck.tick().await;
        self.ticks.heartbeat.tick().await;
        self.ticks.stats.tick().await;
        // Nothing in the window anywhere: no Reader opened, and there is only the end to say.
        if self.search.as_ref().is_some_and(|s| s.all_finished()) {
            self.stop_searching(LiveEnd::SearchCompleted);
        }
        loop {
            if let Some(end) = self.search_said_all() {
                return end;
            }
            let step = self.next_step().await;
            let applied = self.apply(step).await;
            self.publish();
            if let Err(end) = applied {
                return end;
            }
        }
    }

    /// The Readers close at once; what was found still has the drain limit to reach the page.
    fn stop_searching(&mut self, end: LiveEnd) {
        if self.search_end.is_none() {
            self.search_end = Some(end);
            self.feed = Box::new(NoFeed);
            self.ends_at = Instant::now() + SearchSession::drain_limit();
        }
    }

    fn search_said_all(&self) -> Option<LiveEnd> {
        self.search_end
            .clone()
            .filter(|_| self.queue.is_empty() && self.notices.is_empty())
    }

    fn on_searched(
        &mut self,
        event: Option<ReaderEvent>,
        search: &SearchSession,
    ) -> Result<(), LiveEnd> {
        match event {
            Some(ReaderEvent::Message(message)) => {
                self.counts.received += 1;
                let topic = message.topic.clone();
                let observed = search.observe(&message);
                if observed.keep {
                    self.queue.push(message);
                    if self.queue.dropped() > 0 {
                        search.disturbed();
                    }
                }
                self.counts.dropped = self.queue.dropped();
                if observed.finished {
                    self.feed.stop(&topic);
                }
                if let Some(end) = observed.end {
                    self.stop_searching(end);
                }
            }
            // After a gap its place is lost: that partition stops, and says so.
            Some(ReaderEvent::Gap { topic, reason }) => {
                self.counts.gaps += 1;
                self.feed.stop(&topic);
                let ended = search.gap(&topic);
                self.notice(LiveFrame::Gap {
                    reason: "RECONNECTED",
                    topic: Some(topic),
                    dropped: 0,
                    class: Some(state_class(&reason)),
                });
                if let Some(end) = ended {
                    self.stop_searching(end);
                }
            }
            Some(ReaderEvent::Skipped { topic, refusal }) => {
                self.counts.skipped += 1;
                search.skipped(&topic);
                self.notice(LiveFrame::skipped(topic, refusal));
            }
            Some(ReaderEvent::Ended(error)) => return Err(LiveEnd::ReaderEnded(error)),
            None => return Err(reader_stopped()),
        }
        Ok(())
    }

    /// What still waits will not go out if this is the last word, so it counts as dropped.
    fn publish(&self) {
        let dropped = self.queue.dropped() + self.queue.len() as u64 + self.lost;
        *self
            .published
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = LiveCounts {
            dropped,
            ..self.counts
        };
    }

    fn frame_ready(&self, now: Instant) -> bool {
        !self.notices.is_empty()
            || self.heartbeat_due
            || self.stats_due
            || (!self.queue.is_empty() && self.pace.wait_until(now).is_none())
    }

    async fn next_step(&mut self) -> Step {
        let now = Instant::now();
        let ready = self.frame_ready(now);
        if !ready {
            self.stalled_since = None;
        } else if self.stalled_since.is_none() {
            self.stalled_since = Some(now);
        }
        let stalled_at = self.stalled_since.map(|since| since + self.write_limit);
        let pace_at = if self.queue.is_empty() {
            None
        } else {
            self.pace.wait_until(now)
        };
        let Self {
            gone,
            closing,
            ends_at,
            out,
            ticks,
            feed,
            ..
        } = self;
        tokio::select! {
            biased;
            () = closing.cancelled() => Step::End(LiveEnd::ServerClosing),
            () = gone.cancelled() => Step::End(LiveEnd::ClientClosed),
            () = sleep_until(tokio_at(*ends_at)) => Step::TimeUp,
            () = out.closed() => Step::End(LiveEnd::ClientClosed),
            () = sleep_until_some(stalled_at), if stalled_at.is_some() => {
                Step::End(LiveEnd::SlowClient)
            }
            _ = ticks.recheck.tick() => Step::Recheck,
            _ = ticks.heartbeat.tick() => Step::Heartbeat,
            _ = ticks.stats.tick() => Step::Stats,
            reserved = out.reserve_many(2), if ready => match reserved {
                Ok(_) => Step::Writable,
                Err(_) => Step::End(LiveEnd::ClientClosed),
            },
            () = sleep_until_some(pace_at), if pace_at.is_some() && !ready => Step::PaceOver,
            event = feed.next() => Step::Event(event),
        }
    }

    async fn apply(&mut self, step: Step) -> Result<(), LiveEnd> {
        match step {
            Step::End(end) => return Err(end),
            Step::TimeUp => self.time_up()?,
            Step::Event(event) => self.on_event(event)?,
            Step::Writable => self.write_one().await?,
            Step::Recheck => (self.recheck)().await?,
            Step::Heartbeat => self.heartbeat_due = true,
            Step::Stats => {
                self.stats_due = true;
                if let Some(frame) = self.search.as_ref().and_then(|search| search.progress()) {
                    self.notice(frame);
                }
            }
            Step::PaceOver => {}
        }
        Ok(())
    }

    fn notice(&mut self, frame: LiveFrame) {
        if self.notices.len() >= MAX_NOTICES {
            self.notices.pop_front();
        }
        self.notices.push_back(frame.encode());
    }

    /// `ends_at` came: the end of a live session; a search first lets what it found go out.
    fn time_up(&mut self) -> Result<(), LiveEnd> {
        if self.search.is_none() {
            return Err(LiveEnd::DurationReached);
        }
        if let Some(end) = &self.search_end {
            return Err(end.clone());
        }
        self.stop_searching(LiveEnd::DurationReached);
        Ok(())
    }

    fn on_event(&mut self, event: Option<ReaderEvent>) -> Result<(), LiveEnd> {
        if let Some(search) = self.search.clone() {
            return self.on_searched(event, &search);
        }
        match event {
            Some(ReaderEvent::Message(message)) => {
                self.counts.received += 1;
                self.queue.push(message);
                self.counts.dropped = self.queue.dropped();
            }
            Some(ReaderEvent::Gap { topic, reason }) => {
                self.counts.gaps += 1;
                self.notice(LiveFrame::Gap {
                    reason: "RECONNECTED",
                    topic: Some(topic),
                    dropped: 0,
                    class: Some(state_class(&reason)),
                });
            }
            Some(ReaderEvent::Skipped { topic, refusal }) => {
                self.counts.skipped += 1;
                self.notice(LiveFrame::skipped(topic, refusal));
            }
            Some(ReaderEvent::Ended(error)) => return Err(LiveEnd::ReaderEnded(error)),
            None => return Err(reader_stopped()),
        }
        Ok(())
    }

    fn stats_frame(&mut self) -> LiveFrame {
        let (received, sent) = self.counted_last_second;
        self.counted_last_second = (self.counts.received, self.counts.sent);
        LiveFrame::Stats {
            counts: self.counts,
            queued: self.queue.len() as u64,
            received_per_second: self.counts.received - received,
            sent_per_second: self.counts.sent - sent,
        }
    }

    /// The next frame, by order: what was missed is said before what came after it.
    async fn next_frame(&mut self) -> Result<Option<Frame>, LiveEnd> {
        if let Some(frame) = self.notices.pop_front() {
            return Ok(Some(frame));
        }
        if self.stats_due {
            self.stats_due = false;
            return Ok(Some(self.stats_frame().encode()));
        }
        if self.heartbeat_due {
            self.heartbeat_due = false;
            return Ok(Some(
                LiveFrame::Heartbeat {
                    at_ms: now_unix_ms(),
                }
                .encode(),
            ));
        }
        let now = Instant::now();
        if self.pace.wait_until(now).is_some() {
            return Ok(None);
        }
        let gap_due = self.last_gap.is_none_or(|at| now.duration_since(at) >= GAP_EVERY);
        if self.queue.dropped_pending() > 0 && gap_due {
            let dropped = self.queue.take_dropped();
            self.last_gap = Some(now);
            return Ok(Some(
                LiveFrame::Gap {
                    reason: "QUEUE_FULL",
                    topic: None,
                    dropped,
                    class: None,
                }
                .encode(),
            ));
        }
        let Some(message) = self.queue.pop() else {
            return Ok(None);
        };
        let (view, render) = (self.view.clone(), self.render.clone());
        // Parsing and masking up to the message limit is CPU, kept off the async workers.
        let Ok(frame) = tokio::task::spawn_blocking(move || render(message, &view)).await else {
            self.lost += 1;
            return Err(reader_stopped());
        };
        // Evidence a frame has already shown: nothing to write.
        let Some(frame) = frame else {
            return Ok(None);
        };
        self.pace.sent(now);
        self.counts.sent += 1;
        Ok(Some(frame))
    }

    /// `reserve_many` said there is room, and only this task writes, so a send cannot find it full.
    async fn write_one(&mut self) -> Result<(), LiveEnd> {
        let Some(frame) = self.next_frame().await? else {
            return Ok(());
        };
        self.counts.bytes_sent += frame.len() as u64;
        self.stalled_since = None;
        self.out.try_send(frame).map_err(|_| LiveEnd::ClientClosed)
    }
}

pub fn reader_stopped() -> LiveEnd {
    LiveEnd::ReaderEnded(super::frames::StateError::Unavailable(
        "the reader stopped".to_owned(),
    ))
}

/// After the pump: a search compares its partitions, then the last word goes if the page can
/// still hear it, then the session's place is given back (by the caller, dropping its permit).
pub async fn see_out(
    end: LiveEnd,
    out: mpsc::Sender<Frame>,
    counts: &Mutex<LiveCounts>,
    search: Option<&SearchSession>,
) {
    let counts = *counts.lock().unwrap_or_else(|poison| poison.into_inner());
    if let Some(search) = search {
        if counts.dropped > 0 {
            search.disturbed();
        }
        // Only when someone will read the answer, and not on the way out of a closing app.
        if !matches!(end, LiveEnd::ClientClosed | LiveEnd::ServerClosing) {
            search.compare_partitions().await;
        }
    }
    // A slow page gets this too, if it ever reads again; the place is kept for it.
    if end != LiveEnd::ClientClosed {
        let last = match search {
            Some(search) => LiveFrame::SearchEnd(Box::new(search.report(&end))),
            None => LiveFrame::closing(&end),
        };
        let _ = out.try_send(last.encode());
    }
}

#[cfg(test)]
#[path = "pump_tests.rs"]
mod tests;
