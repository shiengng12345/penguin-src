//! One address's state, free of clocks and sockets so tests drive it directly.
//! Slow to mark down, quick to mark up: 3 failed rounds in a row (about 15 s; quick rechecks in between count
//! once) mark it down, any successful round marks it up at once. 10 s grace after start, 8 s after wake, during which a failing address only says "checking".
use std::time::{Duration, Instant};

use serde::Serialize;

/// Fails in a row before a target is down.
pub(crate) const FAILS_TO_BLOCK: u32 = 3;
pub(crate) const START_GRACE: Duration = Duration::from_secs(10);
pub(crate) const WAKE_GRACE: Duration = Duration::from_secs(8);
/// Failures closer than this to the last counted one (a recheck between two 5 s rounds) do not count again.
pub(crate) const FAIL_GAP: Duration = Duration::from_secs(4);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Phase {
    Checking,
    Up,
    Down,
}

#[derive(Debug, Clone)]
pub(crate) struct Machine {
    pub phase: Phase,
    pub failures: u32,
    grace_until: Option<Instant>,
    pub down_since: Option<Instant>,
    last_fail: Option<Instant>,
}

impl Machine {
    pub(crate) fn new(now: Instant) -> Self {
        Self { phase: Phase::Checking, failures: 0, grace_until: Some(now + START_GRACE), down_since: None, last_fail: None }
    }

    pub(crate) fn on_wake(&mut self, now: Instant) {
        self.grace_until = Some(now + WAKE_GRACE);
        self.failures = 0;
        // After a sleep nothing is known yet: every address checks again.
        self.phase = Phase::Checking;
        self.down_since = None;
        self.last_fail = None;
    }

    pub(crate) fn on_round(&mut self, now: Instant, ok: bool) {
        if ok {
            self.failures = 0;
            self.phase = Phase::Up;
            self.grace_until = None;
            self.down_since = None;
            self.last_fail = None;
            return;
        }
        if self.last_fail.is_some_and(|last| now < last + FAIL_GAP) {
            return;
        }
        self.last_fail = Some(now);
        self.failures = self.failures.saturating_add(1);
        let in_grace = self.grace_until.is_some_and(|g| now < g);
        if self.failures >= FAILS_TO_BLOCK && !in_grace {
            if self.phase != Phase::Down {
                self.down_since = Some(now);
            }
            self.phase = Phase::Down;
        }
    }
}
