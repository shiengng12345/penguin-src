//! The gate's decision, free of clocks and sockets so tests drive it directly.
//! Slow to block, quick to open: 3 failed rounds in a row (about 15 s) block,
//! any successful round opens at once. 10 s grace after start, 8 s after wake,
//! during which the gate only says "checking". After 8 s blocked the owner may
//! "use anyway (this time)": up to 4 h, this launch only.
use std::collections::VecDeque;
use std::time::{Duration, Instant};

use serde::Serialize;

pub(crate) const FAILS_TO_BLOCK: u32 = 3;
pub(crate) const START_GRACE: Duration = Duration::from_secs(10);
pub(crate) const WAKE_GRACE: Duration = Duration::from_secs(8);
pub(crate) const OVERRIDE_AFTER: Duration = Duration::from_secs(8);
pub(crate) const OVERRIDE_FOR: Duration = Duration::from_secs(4 * 3600);
/// Five minutes of rounds: what Settings draws as the recent history (diagnostics print the last 20).
const TIMELINE: usize = 60;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Phase {
    Checking,
    Open,
    Blocked,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Round {
    pub at: Instant,
    pub ok: bool,
}

#[derive(Debug)]
pub(crate) struct Machine {
    pub phase: Phase,
    pub failures: u32,
    grace_until: Option<Instant>,
    pub blocked_since: Option<Instant>,
    pub override_until: Option<Instant>,
    pub timeline: VecDeque<Round>,
}

impl Machine {
    pub(crate) fn new(now: Instant) -> Self {
        Self {
            phase: Phase::Checking,
            failures: 0,
            grace_until: Some(now + START_GRACE),
            blocked_since: None,
            override_until: None,
            timeline: VecDeque::new(),
        }
    }

    pub(crate) fn on_wake(&mut self, now: Instant) {
        self.grace_until = Some(now + WAKE_GRACE);
        self.failures = 0;
        if self.phase == Phase::Blocked {
            self.blocked_since = None;
        }
        self.phase = Phase::Checking;
    }

    pub(crate) fn on_round(&mut self, now: Instant, ok: bool) {
        self.timeline.push_back(Round { at: now, ok });
        while self.timeline.len() > TIMELINE {
            self.timeline.pop_front();
        }
        if ok {
            self.failures = 0;
            self.phase = Phase::Open;
            self.grace_until = None;
            self.blocked_since = None;
            // Back online: a later outage asks again.
            self.override_until = None;
            return;
        }
        self.failures = self.failures.saturating_add(1);
        let in_grace = self.grace_until.is_some_and(|g| now < g);
        if self.failures >= FAILS_TO_BLOCK && !in_grace {
            if self.phase != Phase::Blocked {
                self.blocked_since = Some(now);
            }
            self.phase = Phase::Blocked;
        }
    }

    pub(crate) fn override_valid(&self, now: Instant) -> bool {
        self.override_until.is_some_and(|until| now < until)
    }

    /// The whole app and every MCP tool may run.
    pub(crate) fn is_open(&self, now: Instant) -> bool {
        self.phase == Phase::Open || self.override_valid(now)
    }

    pub(crate) fn override_available_at(&self) -> Option<Instant> {
        (self.phase == Phase::Blocked).then(|| self.blocked_since.map(|b| b + OVERRIDE_AFTER)).flatten()
    }

    pub(crate) fn try_override(&mut self, now: Instant) -> Result<Instant, &'static str> {
        match self.override_available_at() {
            Some(at) if now >= at => {
                let until = now + OVERRIDE_FOR;
                self.override_until = Some(until);
                Ok(until)
            }
            Some(_) => Err("wait 8 seconds after the block before using anyway"),
            None => Err("the gate is not blocked"),
        }
    }
}
