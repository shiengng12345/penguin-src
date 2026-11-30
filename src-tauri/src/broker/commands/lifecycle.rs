//! A connection's life beside its settings: stop and resume sending, archive,
//! its masking rules and its two tokens. `broker_list_connection_extras`
//! answers them for every connection; nothing here reaches a broker.
//!
//! Sending stops at once: `broker_send_prepare` and `broker_send_execute`
//! read the same row (`connection_extras::sending_refusal`) before any byte
//! leaves. An archived connection takes no send and opens no topic again.

use serde::{Deserialize, Serialize};

use super::connection::{row_to_dto, save_connection_with_adapter};
use super::{now_ms, CommandError};
use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use crate::broker::connection_extras::{self, checked_rules, ConnectionExtras, MaskRule};
use crate::broker::store::{self, ConnectionRow, ProducePolicyRow};

/// What the Broker pages read about a connection beside `ConnectionDto`.
/// A token's version counts how many times it was set; one saved before the
/// count existed is version 1.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionExtrasDto {
    pub connection_id: String,
    pub config_version: i64,
    pub stopped_at: Option<i64>,
    pub archived_at: Option<i64>,
    pub mask_rules: Vec<MaskRule>,
    pub read_token_version: i64,
    pub send_token_version: i64,
    /// Made by the Broker pages to send to any of its topics: a send token alone makes it writable, so a read-only
    /// one is told to set one. Without it, read-only is the row's own setting, which no token changes.
    pub send_any_topic: bool,
}

fn token_version(sets: i64, saved: bool) -> i64 {
    if saved {
        sets.max(1)
    } else {
        0
    }
}

fn extras_dto(
    row: &ConnectionRow,
    policy: Option<&ProducePolicyRow>,
    extras: &ConnectionExtras,
) -> ConnectionExtrasDto {
    ConnectionExtrasDto {
        connection_id: row.id.clone(),
        config_version: row.config_version,
        stopped_at: extras.stopped_at,
        archived_at: extras.archived_at,
        mask_rules: extras.mask_rules.clone(),
        read_token_version: token_version(extras.read_token_sets, row.secret_handle_id.is_some()),
        send_token_version: token_version(
            extras.send_token_sets,
            policy.is_some_and(|p| p.produce_secret_handle_id.is_some()),
        ),
        send_any_topic: extras.send_any_topic,
    }
}

fn row_of(conn: &rusqlite::Connection, connection_id: &str) -> Result<ConnectionRow, CommandError> {
    store::get_connection(conn, connection_id)?.ok_or_else(|| {
        BrokerError {
            code: BrokerErrorCode::NotFound,
            message: format!("no broker connection found for id {connection_id:?}"),
            retryable: false,
        }
        .into()
    })
}

fn dto_of(conn: &rusqlite::Connection, connection_id: &str) -> Result<ConnectionExtrasDto, CommandError> {
    let row = row_of(conn, connection_id)?;
    let policy = store::get_produce_policy(conn, connection_id)?;
    let extras = connection_extras::get(conn, connection_id)?;
    Ok(extras_dto(&row, policy.as_ref(), &extras))
}

pub(crate) fn list_extras(conn: &rusqlite::Connection) -> Result<Vec<ConnectionExtrasDto>, CommandError> {
    store::list_connections(conn)?
        .iter()
        .map(|row| dto_of(conn, &row.id))
        .collect()
}

fn not_archived(extras: &ConnectionExtras) -> Result<(), BrokerError> {
    if extras.archived_at.is_some() {
        return Err(conflict("this Pulsar is archived: it cannot be changed".to_string()));
    }
    Ok(())
}

pub(crate) fn set_stopped(
    conn: &rusqlite::Connection,
    connection_id: &str,
    stop: bool,
    now: i64,
) -> Result<ConnectionExtrasDto, CommandError> {
    row_of(conn, connection_id)?;
    connection_extras::update(conn, connection_id, now, |extras| {
        not_archived(extras)?;
        // Stopping a stopped one keeps when it first stopped.
        extras.stopped_at = if stop {
            extras.stopped_at.or(Some(now))
        } else {
            None
        };
        Ok(())
    })?;
    dto_of(conn, connection_id)
}

/// Archives the connection the person was looking at: a newer configuration
/// saved since is a conflict, so they see it before it goes.
pub(crate) fn archive(
    conn: &rusqlite::Connection,
    registry: &crate::broker::topic_session::TopicSessionRegistry,
    connection_id: &str,
    expected_config_version: i64,
    now: i64,
) -> Result<ConnectionExtrasDto, CommandError> {
    let row = row_of(conn, connection_id)?;
    if row.config_version != expected_config_version {
        return Err(conflict(format!(
            "this Pulsar changed since it was read (version {} now, {expected_config_version} read): read it again first",
            row.config_version
        ))
        .into());
    }
    connection_extras::update(conn, connection_id, now, |extras| {
        not_archived(extras)?;
        extras.archived_at = Some(now);
        Ok(())
    })?;
    // No topic of an archived Pulsar stays open (Invariant 9: nothing reads it again).
    registry.end_connection(connection_id);
    dto_of(conn, connection_id)
}

pub(crate) fn set_masks(
    conn: &rusqlite::Connection,
    connection_id: &str,
    rules: Vec<MaskRule>,
    now: i64,
) -> Result<ConnectionExtrasDto, CommandError> {
    row_of(conn, connection_id)?;
    let rules = checked_rules(rules)?;
    connection_extras::update(conn, connection_id, now, |extras| {
        not_archived(extras)?;
        extras.mask_rules = rules;
        Ok(())
    })?;
    dto_of(conn, connection_id)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TokenPurpose {
    /// Admin reads and every read here: the connection's own secret.
    Read,
    /// Produce only: kept apart, never used to read (DEC #195).
    Send,
}

/// Writes one token through the same staged keychain save as an upsert, and
/// counts the set. A connection that had no authentication takes JWT, the
/// only token kind a Pulsar token is.
pub(crate) fn set_token(
    conn: &mut rusqlite::Connection,
    adapter: &dyn crate::rest::keychain::KeychainAdapter,
    connection_id: &str,
    purpose: TokenPurpose,
    value: String,
    now: i64,
) -> Result<ConnectionExtrasDto, CommandError> {
    if value.trim().is_empty() {
        return Err("a token cannot be empty".to_string().into());
    }
    let row = row_of(conn, connection_id)?;
    let extras = connection_extras::get(conn, connection_id)?;
    not_archived(&extras)?;
    let policy = store::get_produce_policy(conn, connection_id)?;
    let mut draft = row_to_dto(&row, policy.as_ref());
    if draft.auth_type == "none" {
        draft.auth_type = "jwt".to_string();
    }
    let (secret, produce_secret) = match purpose {
        TokenPurpose::Read => (Some(value), None),
        TokenPurpose::Send => (None, Some(value)),
    };
    let read_now = token_version(extras.read_token_sets, row.secret_handle_id.is_some());
    let send_now = token_version(
        extras.send_token_sets,
        policy
            .as_ref()
            .is_some_and(|p| p.produce_secret_handle_id.is_some()),
    );
    save_connection_with_adapter(conn, draft, secret, produce_secret, adapter)?;
    connection_extras::update(conn, connection_id, now, |extras| {
        // The stored count is the token's version: the one it had, plus this set.
        match purpose {
            TokenPurpose::Read => extras.read_token_sets = read_now + 1,
            TokenPurpose::Send => extras.send_token_sets = send_now + 1,
        }
        Ok(())
    })?;
    dto_of(conn, connection_id)
}

/// The stored token itself, for the page that shows it: stored values are shown in full (the owner's decision of
/// 2026-11-24). `None` when that token was never set. Nothing an AI tool calls reaches this.
pub(crate) fn token_value(
    conn: &rusqlite::Connection,
    adapter: &dyn crate::rest::keychain::KeychainAdapter,
    connection_id: &str,
    purpose: TokenPurpose,
) -> Result<Option<String>, CommandError> {
    let row = row_of(conn, connection_id)?;
    let handle = match purpose {
        TokenPurpose::Read => row.secret_handle_id,
        TokenPurpose::Send => store::get_produce_policy(conn, connection_id)?
            .and_then(|policy| policy.produce_secret_handle_id),
    };
    match handle {
        Some(handle) => Ok(adapter.get(super::KEYCHAIN_SERVICE, &handle)?),
        None => Ok(None),
    }
}

fn conflict(message: String) -> crate::broker::envelope::BrokerError {
    crate::broker::envelope::BrokerError {
        code: crate::broker::envelope::BrokerErrorCode::Conflict,
        message,
        retryable: false,
    }
}

#[tauri::command]
pub async fn broker_list_connection_extras() -> Result<Vec<ConnectionExtrasDto>, CommandError> {
    list_extras(&crate::db::open_product_db_shared()?)
}

#[tauri::command]
pub async fn broker_stop_connection(connection_id: String) -> Result<ConnectionExtrasDto, CommandError> {
    set_stopped(
        &crate::db::open_product_db_shared()?,
        &connection_id,
        true,
        now_ms(),
    )
}

#[tauri::command]
pub async fn broker_resume_connection(
    connection_id: String,
) -> Result<ConnectionExtrasDto, CommandError> {
    set_stopped(
        &crate::db::open_product_db_shared()?,
        &connection_id,
        false,
        now_ms(),
    )
}

#[tauri::command]
pub async fn broker_archive_connection(
    connection_id: String,
    expected_config_version: i64,
) -> Result<ConnectionExtrasDto, CommandError> {
    archive(
        &crate::db::open_product_db_shared()?,
        crate::broker::topic_session::TopicSessionRegistry::global(),
        &connection_id,
        expected_config_version,
        now_ms(),
    )
}

#[tauri::command]
pub async fn broker_set_connection_masks(
    connection_id: String,
    rules: Vec<MaskRule>,
) -> Result<ConnectionExtrasDto, CommandError> {
    set_masks(
        &crate::db::open_product_db_shared()?,
        &connection_id,
        rules,
        now_ms(),
    )
}

/// The value goes to Penguin's credential store; the answer says only the
/// token's new version (the page reads the value with `broker_connection_token_value`).
#[tauri::command]
pub async fn broker_set_connection_token(
    connection_id: String,
    purpose: TokenPurpose,
    value: String,
) -> Result<ConnectionExtrasDto, CommandError> {
    let mut conn = crate::db::open_product_db_shared()?;
    let set = set_token(
        &mut conn,
        crate::rest::keychain::active_adapter(),
        &connection_id,
        purpose,
        value,
        now_ms(),
    )?;
    crate::settings_transfer::credentials_changed();
    Ok(set)
}

/// UI only: the Pulsar's settings page shows a stored token in full. No AI tool
/// reads one back (`scripts/ai-capability-exemptions.json`).
#[tauri::command]
pub async fn broker_connection_token_value(
    connection_id: String,
    purpose: TokenPurpose,
) -> Result<Option<String>, CommandError> {
    token_value(
        &crate::db::open_product_db_shared()?,
        crate::rest::keychain::active_adapter(),
        &connection_id,
        purpose,
    )
}

#[cfg(test)]
#[path = "lifecycle_tests.rs"]
mod tests;
