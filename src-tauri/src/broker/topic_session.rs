//! Invariant 9 gate (spec §3, §4.2, §9): a loading read is allowed only for
//! a topic opened in *this session* through the §4.2 open rule. A session is
//! process memory only — an app restart empties it — and the webview begins
//! a new one on every reconnect or connection switch, which ends the page's
//! older sessions of that connection (never the AI's: `SessionOwner`). Tabs restored after any of those therefore
//! hold an unknown or ended session and are refused before any HTTP request
//! until they are activated through `broker_open_topic` again.
//!
//! The open rule records whether the topic is partitioned (review I3); later
//! reads use that recorded layout, never one supplied by the webview.
//!
//! User-facing messages are one short sentence (Ruling B11); the invariant
//! name stays in comments and tests.

use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

/// Who began a session. A new session ends only the same owner's older sessions of the connection, so the AI
/// never ends the Broker page's (and the page's reconnect never ends the AI's).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum SessionOwner {
    /// The Broker page (`broker_begin_topic_session`).
    Page,
    /// The AI's `broker_begin_topic_session`.
    Ai,
    /// One AI call's own session (`broker_topic_tail` without a session): ends nothing; the call ends it (`end`).
    Call,
}

struct Session {
    owner: SessionOwner,
    connection_id: String,
    config_version: i64,
    /// Opened full name → what this session knows about it.
    opened: HashMap<String, OpenedTopic>,
}

#[derive(Clone, Copy)]
struct OpenedTopic {
    /// Whether the open rule found it partitioned.
    partitioned: bool,
    /// `deleteWhileInactive` of the topic's applied policy (topic level
    /// included) from this open's latest workspace read; `None` until read.
    applied_deletes: Option<bool>,
}

impl Session {
    fn belongs_to(&self, connection_id: &str, config_version: i64) -> bool {
        self.connection_id == connection_id && self.config_version == config_version
    }
}

pub struct TopicSessionRegistry {
    sessions: Mutex<HashMap<String, Session>>,
}

impl Default for TopicSessionRegistry {
    fn default() -> Self {
        Self::new()
    }
}

/// A loading read for a topic not opened in this live session (Invariant 9).
pub fn not_opened_error(full_name: &str) -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::ReadOnlyBlocked,
        message: format!("Not opened in this session: open {full_name} first."),
        retryable: false,
    }
}

/// The read's partition layout differs from the one recorded at open time.
pub fn partition_mismatch_error(full_name: &str) -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::ReadOnlyBlocked,
        message: format!("Partition layout changed: open {full_name} again."),
        retryable: false,
    }
}

/// The session id is unknown (app restart) or ended (reconnect, connection
/// switch, connection deleted, config version changed).
pub fn stale_session_error() -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::ReadOnlyBlocked,
        message: "Stale topic session: open the topic again.".to_string(),
        retryable: false,
    }
}

impl TopicSessionRegistry {
    pub fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
        }
    }

    pub fn global() -> &'static TopicSessionRegistry {
        static GLOBAL: OnceLock<TopicSessionRegistry> = OnceLock::new();
        GLOBAL.get_or_init(TopicSessionRegistry::new)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Session>> {
        self.sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Starts a Broker page session for the connection's current config
    /// version and ends the page's other sessions of that connection.
    pub fn begin(&self, connection_id: &str, config_version: i64) -> String {
        self.begin_for(SessionOwner::Page, connection_id, config_version)
    }

    /// Starts a session of `owner`; ends that owner's other sessions of the
    /// connection (a `Call` session ends none).
    pub fn begin_for(&self, owner: SessionOwner, connection_id: &str, config_version: i64) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        let mut sessions = self.lock();
        if owner != SessionOwner::Call {
            sessions.retain(|_, session| session.connection_id != connection_id || session.owner != owner);
        }
        sessions.insert(
            id.clone(),
            Session {
                owner,
                connection_id: connection_id.to_string(),
                config_version,
                opened: HashMap::new(),
            },
        );
        id
    }

    pub fn has_session(&self, session_id: &str, connection_id: &str, config_version: i64) -> bool {
        self.lock()
            .get(session_id)
            .is_some_and(|session| session.belongs_to(connection_id, config_version))
    }

    /// Records a topic opened through the open rule, with its partition
    /// layout. A stale or foreign session is refused.
    pub fn mark_opened(
        &self,
        session_id: &str,
        connection_id: &str,
        config_version: i64,
        full_name: &str,
        partitioned: bool,
    ) -> Result<(), BrokerError> {
        let mut sessions = self.lock();
        match sessions.get_mut(session_id) {
            Some(session) if session.belongs_to(connection_id, config_version) => {
                // A fresh open starts with nothing read about the topic.
                session.opened.insert(
                    full_name.to_string(),
                    OpenedTopic {
                        partitioned,
                        applied_deletes: None,
                    },
                );
                Ok(())
            }
            _ => Err(stale_session_error()),
        }
    }

    /// `Some(partitioned)` only for a topic opened in that live session.
    pub fn opened_partitioned(
        &self,
        session_id: &str,
        connection_id: &str,
        config_version: i64,
        full_name: &str,
    ) -> Option<bool> {
        self.lock()
            .get(session_id)
            .filter(|session| session.belongs_to(connection_id, config_version))
            .and_then(|session| session.opened.get(full_name))
            .map(|topic| topic.partitioned)
    }

    pub fn is_opened(
        &self,
        session_id: &str,
        connection_id: &str,
        config_version: i64,
        full_name: &str,
    ) -> bool {
        self.opened_partitioned(session_id, connection_id, config_version, full_name)
            .is_some()
    }

    /// Remembers the applied policy's `deleteWhileInactive` that a workspace
    /// read of this opened topic observed; ignored for a stale session or a
    /// topic not opened in it.
    pub fn record_applied_deletes(
        &self,
        session_id: &str,
        connection_id: &str,
        config_version: i64,
        full_name: &str,
        deletes: bool,
    ) {
        let mut sessions = self.lock();
        if let Some(topic) = sessions
            .get_mut(session_id)
            .filter(|session| session.belongs_to(connection_id, config_version))
            .and_then(|session| session.opened.get_mut(full_name))
        {
            topic.applied_deletes = Some(deletes);
        }
    }

    /// The applied policy's `deleteWhileInactive` recorded for this open, if
    /// a workspace read observed it.
    pub fn applied_deletes(
        &self,
        session_id: &str,
        connection_id: &str,
        config_version: i64,
        full_name: &str,
    ) -> Option<bool> {
        self.lock()
            .get(session_id)
            .filter(|session| session.belongs_to(connection_id, config_version))
            .and_then(|session| session.opened.get(full_name))
            .and_then(|topic| topic.applied_deletes)
    }

    pub fn close(&self, session_id: &str, full_name: &str) {
        if let Some(session) = self.lock().get_mut(session_id) {
            session.opened.remove(full_name);
        }
    }

    /// Ends one session (its opened topics with it).
    pub fn end(&self, session_id: &str) {
        self.lock().remove(session_id);
    }

    pub fn end_connection(&self, connection_id: &str) {
        self.lock()
            .retain(|_, session| session.connection_id != connection_id);
    }

    /// The connection a live session belongs to; `None` once it ended (or never was).
    pub fn connection_of(&self, session_id: &str) -> Option<String> {
        self.lock().get(session_id).map(|session| session.connection_id.clone())
    }

    pub fn opened(&self, session_id: &str) -> Vec<String> {
        let mut topics: Vec<String> = self
            .lock()
            .get(session_id)
            .map(|session| session.opened.keys().cloned().collect())
            .unwrap_or_default();
        topics.sort();
        topics
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::broker::envelope::BrokerErrorCode;

    const T: &str = "persistent://public/p1/orders";

    #[test]
    fn a_topic_is_readable_only_after_it_is_opened_in_this_session() {
        let registry = TopicSessionRegistry::new();
        let session = registry.begin("c1", 3);
        assert!(!registry.is_opened(&session, "c1", 3, T));
        registry.mark_opened(&session, "c1", 3, T, false).unwrap();
        assert!(registry.is_opened(&session, "c1", 3, T));
        assert_eq!(registry.opened(&session), [T]);
    }

    #[test]
    fn the_applied_policy_verdict_belongs_to_one_open_of_a_live_session() {
        let registry = TopicSessionRegistry::new();
        let session = registry.begin("c1", 3);
        registry.record_applied_deletes(&session, "c1", 3, T, false);
        assert_eq!(
            registry.applied_deletes(&session, "c1", 3, T),
            None,
            "not opened"
        );
        registry.mark_opened(&session, "c1", 3, T, false).unwrap();
        registry.record_applied_deletes(&session, "c1", 4, T, true);
        assert_eq!(
            registry.applied_deletes(&session, "c1", 3, T),
            None,
            "stale write"
        );
        registry.record_applied_deletes(&session, "c1", 3, T, false);
        assert_eq!(registry.applied_deletes(&session, "c1", 3, T), Some(false));
        assert_eq!(
            registry.applied_deletes(&session, "c2", 3, T),
            None,
            "foreign read"
        );
        registry.mark_opened(&session, "c1", 3, T, false).unwrap();
        assert_eq!(
            registry.applied_deletes(&session, "c1", 3, T),
            None,
            "a fresh open"
        );
    }

    #[test]
    fn the_registry_remembers_whether_the_opened_topic_is_partitioned() {
        let registry = TopicSessionRegistry::new();
        let session = registry.begin("c1", 3);
        assert_eq!(registry.opened_partitioned(&session, "c1", 3, T), None);
        registry.mark_opened(&session, "c1", 3, T, true).unwrap();
        assert_eq!(
            registry.opened_partitioned(&session, "c1", 3, T),
            Some(true)
        );
        assert_eq!(registry.opened_partitioned(&session, "c1", 4, T), None);
        assert!(partition_mismatch_error(T)
            .message
            .starts_with("Partition layout changed:"));
    }

    #[test]
    fn a_new_session_for_the_connection_ends_the_old_one() {
        let registry = TopicSessionRegistry::new();
        let first = registry.begin("c1", 3);
        registry.mark_opened(&first, "c1", 3, T, false).unwrap();
        let second = registry.begin("c1", 3);
        assert_ne!(first, second);
        assert!(!registry.has_session(&first, "c1", 3));
        assert!(!registry.is_opened(&first, "c1", 3, T));
        assert!(!registry.is_opened(&second, "c1", 3, T));
        let error = registry.mark_opened(&first, "c1", 3, T, false).unwrap_err();
        assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked);
        assert!(error.message.starts_with("Stale topic session"));
    }

    #[test]
    fn the_ai_never_ends_the_pages_session_and_a_call_session_ends_nothing() {
        let registry = TopicSessionRegistry::new();
        let page = registry.begin("c1", 3);
        registry.mark_opened(&page, "c1", 3, T, false).unwrap();
        let ai = registry.begin_for(SessionOwner::Ai, "c1", 3);
        let call = registry.begin_for(SessionOwner::Call, "c1", 3);
        assert!(registry.is_opened(&page, "c1", 3, T), "the AI's sessions leave the page's open tab alone");
        assert!(registry.has_session(&ai, "c1", 3), "a call session ends nothing");
        registry.end(&call);
        assert!(!registry.has_session(&call, "c1", 3));
        let ai_again = registry.begin_for(SessionOwner::Ai, "c1", 3);
        assert!(!registry.has_session(&ai, "c1", 3), "the AI's new session ends its own older one");
        assert!(registry.has_session(&ai_again, "c1", 3) && registry.is_opened(&page, "c1", 3, T));
        let page_again = registry.begin("c1", 3);
        assert!(!registry.has_session(&page, "c1", 3) && registry.has_session(&ai_again, "c1", 3), "the page's reconnect ends only its own");
        registry.end_connection("c1");
        assert!(!registry.has_session(&ai_again, "c1", 3) && !registry.has_session(&page_again, "c1", 3));
    }

    #[test]
    fn another_connection_or_config_version_never_matches() {
        let registry = TopicSessionRegistry::new();
        let session = registry.begin("c1", 3);
        registry.mark_opened(&session, "c1", 3, T, false).unwrap();
        assert!(!registry.is_opened(&session, "c2", 3, T));
        assert!(!registry.is_opened(&session, "c1", 4, T));
        let other = registry.begin("c2", 1);
        assert!(
            registry.has_session(&session, "c1", 3),
            "sessions of other connections survive"
        );
        assert!(registry.has_session(&other, "c2", 1));
    }

    #[test]
    fn closing_a_tab_and_ending_a_connection_stop_reads() {
        let registry = TopicSessionRegistry::new();
        let session = registry.begin("c1", 3);
        registry.mark_opened(&session, "c1", 3, T, false).unwrap();
        registry.close(&session, T);
        assert!(!registry.is_opened(&session, "c1", 3, T));
        registry.mark_opened(&session, "c1", 3, T, false).unwrap();
        registry.end_connection("c1");
        assert!(!registry.has_session(&session, "c1", 3));
    }

    #[test]
    fn a_fresh_registry_models_an_app_restart() {
        let before = TopicSessionRegistry::new();
        let session = before.begin("c1", 3);
        before.mark_opened(&session, "c1", 3, T, false).unwrap();
        let after_restart = TopicSessionRegistry::new();
        assert!(!after_restart.is_opened(&session, "c1", 3, T));
        assert!(not_opened_error(T)
            .message
            .starts_with("Not opened in this session:"));
    }

    #[test]
    fn refusal_messages_are_one_short_sentence_without_spec_jargon() {
        for error in [
            not_opened_error(T),
            stale_session_error(),
            partition_mismatch_error(T),
        ] {
            assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked);
            assert!(!error.retryable);
            assert!(!error.message.contains("Invariant"), "{}", error.message);
            assert!(!error.message.contains('§'), "{}", error.message);
            assert_eq!(error.message.matches(". ").count(), 0, "{}", error.message);
            assert!(error.message.ends_with('.'), "{}", error.message);
        }
    }
}
