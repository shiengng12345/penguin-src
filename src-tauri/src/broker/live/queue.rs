//! What stands between a live Reader and a page that may be slower: a queue that loses the
//! oldest instead of growing, and a pace. Pure, so both are tested without a broker or a clock.

use std::collections::VecDeque;
use std::fmt;
use std::time::{Duration, Instant};

/// Why these bytes are not the message itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Opaque {
    Encrypted,
    Chunk { chunk_id: Option<u32>, chunks: u32 },
}

impl Opaque {
    /// As the messages view words a limit.
    pub fn words(self) -> serde_json::Value {
        match self {
            Self::Encrypted => serde_json::json!({ "kind": "encrypted" }),
            Self::Chunk { chunk_id, chunks } => {
                serde_json::json!({ "kind": "chunk", "chunk_id": chunk_id, "chunks": chunks })
            }
        }
    }
}

/// One message, unmasked: it is masked before anything leaves for the page. Debug shows only
/// its place and size, so a stray log line cannot print a body.
pub struct LiveMessage {
    /// The partition it came from.
    pub topic: String,
    pub ledger_id: u64,
    pub entry_id: u64,
    pub batch_index: Option<i32>,
    /// How many items the entry holds, so whoever reads knows when it has read all of it.
    pub batch_size: u32,
    pub publish_time_ms: u64,
    pub producer_name: String,
    pub key: Option<String>,
    pub properties: Vec<(String, String)>,
    pub bytes: Vec<u8>,
    /// Set when `bytes` are not the message itself: encrypted, or one chunk of it.
    pub opaque: Option<Opaque>,
}

impl LiveMessage {
    /// What it holds in memory, near enough to budget by: everything from the broker.
    pub fn held_bytes(&self) -> usize {
        self.bytes.len()
            + self.producer_name.len()
            + self.key.as_ref().map_or(0, String::len)
            + self
                .properties
                .iter()
                .map(|(key, value)| key.len() + value.len())
                .sum::<usize>()
    }
}

impl fmt::Debug for LiveMessage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LiveMessage")
            .field("topic", &self.topic)
            .field("ledger_id", &self.ledger_id)
            .field("entry_id", &self.entry_id)
            .field("batch_index", &self.batch_index)
            .field("bytes", &self.bytes.len())
            .finish_non_exhaustive()
    }
}

/// Holds at most `max_messages`, and at most `max_bytes` unless a single message is larger
/// than that alone.
#[derive(Debug)]
pub struct LiveQueue {
    items: VecDeque<LiveMessage>,
    bytes: usize,
    max_messages: usize,
    max_bytes: usize,
    dropped_since_asked: u64,
    dropped: u64,
}

impl LiveQueue {
    pub fn new(max_messages: u32, max_bytes: usize) -> Self {
        Self {
            items: VecDeque::new(),
            bytes: 0,
            max_messages: (max_messages as usize).max(1),
            max_bytes,
            dropped_since_asked: 0,
            dropped: 0,
        }
    }

    pub fn push(&mut self, message: LiveMessage) {
        self.bytes += message.held_bytes();
        self.items.push_back(message);
        while self.items.len() > self.max_messages
            || (self.bytes > self.max_bytes && self.items.len() > 1)
        {
            if let Some(oldest) = self.pop() {
                drop(oldest);
                self.dropped += 1;
                self.dropped_since_asked += 1;
            }
        }
    }

    pub fn pop(&mut self) -> Option<LiveMessage> {
        let message = self.items.pop_front()?;
        self.bytes -= message.held_bytes();
        Some(message)
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    #[cfg(test)]
    pub fn bytes(&self) -> usize {
        self.bytes
    }

    /// All lost so far.
    pub fn dropped(&self) -> u64 {
        self.dropped
    }

    /// Lost and not yet reported.
    pub fn dropped_pending(&self) -> u64 {
        self.dropped_since_asked
    }

    /// Lost since the last time this was asked, so each loss is reported once.
    pub fn take_dropped(&mut self) -> u64 {
        std::mem::take(&mut self.dropped_since_asked)
    }
}

/// Spaces messages evenly, so no second ever holds more than `per_second` and a burst after a
/// quiet minute is not a burst at the page.
#[derive(Debug)]
pub struct LivePace {
    interval: Duration,
    next: Option<Instant>,
}

impl LivePace {
    pub fn new(per_second: u32) -> Self {
        Self {
            interval: Duration::from_secs(1) / per_second.max(1),
            next: None,
        }
    }

    /// When the next message may go; `None` means now.
    pub fn wait_until(&self, now: Instant) -> Option<Instant> {
        self.next.filter(|next| *next > now)
    }

    /// One went at `now`. The next slot follows the last slot, not `now`: a send late by a timer
    /// tick does not lower the rate. Late by a whole slot or more (idle), it starts again from `now`.
    pub fn sent(&mut self, now: Instant) {
        let base = self
            .next
            .filter(|next| now < *next + self.interval)
            .unwrap_or(now);
        self.next = Some(base + self.interval);
    }
}

#[cfg(test)]
pub(super) fn test_message(entry_id: u64, size: usize) -> LiveMessage {
    LiveMessage {
        topic: "persistent://t/n/x".into(),
        ledger_id: 1,
        entry_id,
        batch_index: None,
        batch_size: 1,
        publish_time_ms: 0,
        producer_name: String::new(),
        key: None,
        properties: Vec::new(),
        bytes: vec![0; size],
        opaque: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(entry_id: u64, size: usize) -> LiveMessage {
        test_message(entry_id, size)
    }

    #[test]
    fn a_full_queue_loses_the_oldest_and_counts_each_loss_once() {
        let mut queue = LiveQueue::new(3, 1024);
        for entry in 0..5 {
            queue.push(message(entry, 1));
        }
        assert_eq!(queue.len(), 3);
        assert_eq!(queue.take_dropped(), 2);
        assert_eq!(queue.take_dropped(), 0, "reported once");
        queue.push(message(5, 1));
        assert_eq!(queue.take_dropped(), 1);
        assert_eq!(queue.dropped(), 3, "the total stays");
        assert_eq!(queue.pop().unwrap().entry_id, 3, "the oldest went");
    }

    #[test]
    fn bytes_are_a_limit_of_their_own() {
        let mut queue = LiveQueue::new(100, 10);
        for entry in 0..3 {
            queue.push(message(entry, 4));
        }
        assert_eq!(queue.len(), 2);
        assert!(queue.bytes() <= 10);
        assert_eq!(queue.dropped(), 1);
    }

    #[test]
    fn a_message_above_the_cap_is_kept_alone_rather_than_lost_for_ever() {
        let mut queue = LiveQueue::new(100, 10);
        queue.push(message(0, 4));
        queue.push(message(1, 50));
        assert_eq!(queue.len(), 1);
        assert_eq!(queue.pop().unwrap().entry_id, 1);
        assert_eq!(queue.bytes(), 0);
    }

    /// However many arrive, what is held stays under the caps: a slow page grows nothing.
    #[test]
    fn a_hundred_thousand_messages_never_go_over_either_cap() {
        let mut queue = LiveQueue::new(64, 8 * 1024);
        for entry in 0..100_000 {
            queue.push(message(entry, 512));
            assert!(queue.len() <= 64);
            assert!(queue.bytes() <= 8 * 1024);
        }
        assert_eq!(
            queue.dropped() + queue.len() as u64,
            100_000,
            "all accounted for"
        );
    }

    #[test]
    fn the_pace_spaces_messages_at_the_rate() {
        let start = Instant::now();
        let mut pace = LivePace::new(200);
        assert_eq!(pace.wait_until(start), None, "the first goes at once");
        pace.sent(start);
        let next = pace.wait_until(start).unwrap();
        assert_eq!(next - start, Duration::from_millis(5));
        assert_eq!(pace.wait_until(next), None);
        assert_eq!(pace.wait_until(next + Duration::from_secs(60)), None);
    }

    #[test]
    fn the_pace_keeps_its_rate_when_each_send_is_a_little_late() {
        let start = Instant::now();
        let mut pace = LivePace::new(200);
        pace.sent(start);
        // Every send 1.5 ms after its slot (a timer tick): 200 of them still take 1 s, not 1.3 s.
        let mut at = start;
        for _ in 0..200 {
            at = pace.wait_until(at).unwrap() + Duration::from_micros(1500);
            pace.sent(at);
        }
        assert_eq!(
            pace.wait_until(at).unwrap() - start,
            Duration::from_millis(1005)
        );
        // Never two at once: the slot after a late send is still ahead of it.
        assert!(pace.wait_until(at).is_some());
        // After a quiet minute it starts again from the send, with no burst saved up.
        let later = at + Duration::from_secs(60);
        pace.sent(later);
        assert_eq!(
            pace.wait_until(later).unwrap() - later,
            Duration::from_millis(5)
        );
    }

    #[test]
    fn a_live_message_debug_prints_no_body() {
        let mut held = message(1, 0);
        held.bytes = b"canary-body".to_vec();
        held.key = Some("canary-key".into());
        held.properties = vec![("trace".into(), "canary-value".into())];
        let printed = format!("{held:?}");
        assert!(!printed.contains("canary"), "{printed}");
        assert_eq!(held.held_bytes(), 11 + 10 + 5 + 12);
    }
}
