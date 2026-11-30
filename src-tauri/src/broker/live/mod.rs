//! Watching a topic as messages arrive, and searching a window of up to three topics for a
//! value a person typed. Both read through non-durable Readers with a random subscription name
//! (`penguin-live-<uuid>`), one per partition: nothing is acknowledged on anyone's cursor, no
//! subscription outlives the socket (Phase 0 P0-5), and nothing is kept once the page has it.
//!
//! Invariant 9: a Reader loads its topic, so both are refused, before any request, for a topic
//! that was not opened in this session through the open rule (`topic_session`).
//!
//! The page reads what the console's live route and search wrote as SSE: the same frame names
//! and fields (`opened`, `message`, `stats`, `gap`, `skipped`, `heartbeat`, `closing`; `found`,
//! `search_progress`, `search_end`), here sent through a `tauri::ipc::Channel` that the page
//! turns back into an SSE body. Budgets and endings are the console's: a queue that drops the
//! oldest, a pace, a heartbeat, a session limit, a slow page that loses its session, and a
//! Reader closed on Stop, on leaving, on a closed window and on exit.
mod commands;
mod frames;
#[cfg(test)]
mod local_pulsar_tests;
mod pump;
mod queue;
mod reader;
/// The process's one log capture, shared with the send-side connection tests.
#[cfg(test)]
pub(crate) use reader::client_tests as reader_client_tests;
mod search;
mod search_run;
mod sessions;
mod settings;

pub use commands::*;
pub use sessions::{close_all, close_every, close_window, page_load, running_count};
/// Shared with the send guard, which warns on a malformed `traceparent` property.
pub(crate) use search::valid_traceparent;
