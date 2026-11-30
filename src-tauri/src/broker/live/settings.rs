//! The console's reader and search numbers, as its defaults set them. One person uses this app,
//! so its per-person limits are the limits.

use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReaderSettings {
    /// Live sessions open at one time.
    pub max_sessions: usize,
    pub max_partitions: u64,
    pub max_session_seconds: u64,
    /// What waits between the broker and the page; when full the oldest is dropped.
    pub queue_messages: u32,
    pub queue_bytes: usize,
    pub messages_per_second: u32,
    /// A larger message goes to the page as its place and size.
    pub max_message_bytes: usize,
    /// Message permits the broker holds at one time, shared by the partitions.
    pub flow_credit: u32,
    pub heartbeat_seconds: u64,
    /// How often the connection is read again.
    pub recheck_seconds: u64,
    /// A page not taking a frame for this long loses the session.
    pub write_timeout_seconds: u64,
    pub open_timeout: Duration,
}

impl Default for ReaderSettings {
    fn default() -> Self {
        Self {
            max_sessions: 2,
            max_partitions: 16,
            max_session_seconds: 1800,
            queue_messages: 64,
            queue_bytes: 8 * 1024 * 1024,
            messages_per_second: 200,
            max_message_bytes: 256 * 1024,
            flow_credit: 16,
            heartbeat_seconds: 15,
            recheck_seconds: 15,
            write_timeout_seconds: 10,
            open_timeout: Duration::from_secs(10),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchSettings {
    pub max_running: usize,
    pub max_seconds: u64,
    pub max_read_bytes: u64,
    pub max_matches: u32,
    pub min_value_chars: u32,
    pub max_window_seconds: u64,
    /// Past this a Reader stops asking for more, and falls behind; that shows as not proven.
    pub reader_bytes_per_second: u64,
    pub admin_concurrency: usize,
    pub admin_timeout: Duration,
}

impl Default for SearchSettings {
    fn default() -> Self {
        Self {
            max_running: 1,
            max_seconds: 60,
            max_read_bytes: 256 * 1024 * 1024,
            max_matches: 200,
            min_value_chars: 4,
            max_window_seconds: 86_400,
            reader_bytes_per_second: 2 * 1024 * 1024,
            admin_concurrency: 2,
            admin_timeout: Duration::from_millis(5000),
        }
    }
}
