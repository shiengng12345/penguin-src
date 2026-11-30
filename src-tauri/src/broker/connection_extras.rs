//! What the Broker pages keep about a connection beside its row: whether
//! sending is stopped, whether it is archived, the masking rules applied to
//! messages read through it, how many times each token was set, and whether
//! it may send to any of its topics.
//!
//! A table of its own (created here, on first use) so the connection row and
//! its migrations stay as they are: an older database simply has no extras
//! yet, which reads as "sending on, not archived, no rules, tokens as the row
//! holds them".

use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

/// One masking rule: a property or JSON key named exactly so, or containing
/// this text (case-insensitive), shows as `***` in a viewed message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum MaskRule {
    Exact { exact: String },
    Contains { contains: String },
}

impl MaskRule {
    pub fn matches(&self, key: &str) -> bool {
        match self {
            Self::Exact { exact } => key.eq_ignore_ascii_case(exact),
            Self::Contains { contains } => key
                .to_ascii_lowercase()
                .contains(&contains.to_ascii_lowercase()),
        }
    }
}

/// The most rules one connection keeps, and the longest key text: enough for
/// any real list, small enough that a mistaken paste cannot slow every read.
pub const MAX_MASK_RULES: usize = 64;
pub const MAX_MASK_KEY_CHARS: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ConnectionExtras {
    pub connection_id: String,
    pub stopped_at: Option<i64>,
    pub archived_at: Option<i64>,
    pub mask_rules: Vec<MaskRule>,
    pub read_token_sets: i64,
    pub send_token_sets: i64,
    /// Set when the connection was made by the Broker pages: any topic in it may
    /// be sent to unless it is read-only (`any_topic_read_only`: a read token
    /// held without a send token). A connection made before (no row, or a row
    /// from before the column) keeps its Produce allowlist: this is never turned
    /// on for an existing one.
    pub send_any_topic: bool,
}

impl ConnectionExtras {
    fn none(connection_id: &str) -> Self {
        Self {
            connection_id: connection_id.to_string(),
            ..Self::default()
        }
    }
}

fn db_err(e: rusqlite::Error) -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::SourceUnavailable,
        message: e.to_string(),
        retryable: false,
    }
}

pub fn ensure_table(conn: &Connection) -> Result<(), BrokerError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS broker_connection_extras (
            connection_id    TEXT PRIMARY KEY,
            stopped_at       INTEGER,
            archived_at      INTEGER,
            mask_rules_json  TEXT NOT NULL DEFAULT '[]',
            read_token_sets  INTEGER NOT NULL DEFAULT 0,
            send_token_sets  INTEGER NOT NULL DEFAULT 0,
            send_any_topic   INTEGER NOT NULL DEFAULT 0,
            updated_at       INTEGER NOT NULL
        );",
    )
    .map_err(db_err)?;
    // A table from before the column: every row in it keeps its allowlist (0).
    let has_column = conn
        .prepare("SELECT 1 FROM pragma_table_info('broker_connection_extras') WHERE name = 'send_any_topic'")
        .and_then(|mut statement| statement.exists([]))
        .map_err(db_err)?;
    if !has_column {
        if let Err(error) = conn.execute(
            "ALTER TABLE broker_connection_extras ADD COLUMN send_any_topic INTEGER NOT NULL DEFAULT 0",
            [],
        ) {
            // Two openers racing: the loser's duplicate column is the migration done.
            if !error.to_string().contains("duplicate column name") {
                return Err(db_err(error));
            }
        }
    }
    Ok(())
}

fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<(ConnectionExtras, String)> {
    Ok((
        ConnectionExtras {
            connection_id: row.get("connection_id")?,
            stopped_at: row.get("stopped_at")?,
            archived_at: row.get("archived_at")?,
            mask_rules: Vec::new(),
            read_token_sets: row.get("read_token_sets")?,
            send_token_sets: row.get("send_token_sets")?,
            send_any_topic: row.get::<_, i64>("send_any_topic")? != 0,
        },
        row.get("mask_rules_json")?,
    ))
}

fn with_rules(
    (mut extras, json): (ConnectionExtras, String),
) -> Result<ConnectionExtras, BrokerError> {
    extras.mask_rules = serde_json::from_str(&json).map_err(|e| BrokerError {
        code: BrokerErrorCode::MalformedResponse,
        message: format!("stored masking rules are unreadable: {e}"),
        retryable: false,
    })?;
    Ok(extras)
}

pub fn get(conn: &Connection, connection_id: &str) -> Result<ConnectionExtras, BrokerError> {
    ensure_table(conn)?;
    let found = conn
        .query_row(
            "SELECT * FROM broker_connection_extras WHERE connection_id = ?1",
            params![connection_id],
            from_row,
        )
        .optional()
        .map_err(db_err)?;
    match found {
        Some(found) => with_rules(found),
        None => Ok(ConnectionExtras::none(connection_id)),
    }
}

pub fn list(conn: &Connection) -> Result<Vec<ConnectionExtras>, BrokerError> {
    ensure_table(conn)?;
    let mut statement = conn
        .prepare("SELECT * FROM broker_connection_extras ORDER BY connection_id")
        .map_err(db_err)?;
    let rows = statement
        .query_map([], from_row)
        .map_err(db_err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(db_err)?;
    rows.into_iter().map(with_rules).collect()
}

fn put(conn: &Connection, extras: &ConnectionExtras, now: i64) -> Result<(), BrokerError> {
    ensure_table(conn)?;
    let rules = serde_json::to_string(&extras.mask_rules).map_err(|e| BrokerError {
        code: BrokerErrorCode::MalformedResponse,
        message: e.to_string(),
        retryable: false,
    })?;
    conn.execute(
        "INSERT INTO broker_connection_extras
            (connection_id, stopped_at, archived_at, mask_rules_json, read_token_sets, send_token_sets,
             send_any_topic, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(connection_id) DO UPDATE SET
            stopped_at=excluded.stopped_at, archived_at=excluded.archived_at,
            mask_rules_json=excluded.mask_rules_json, read_token_sets=excluded.read_token_sets,
            send_token_sets=excluded.send_token_sets, send_any_topic=excluded.send_any_topic,
            updated_at=excluded.updated_at",
        params![
            extras.connection_id,
            extras.stopped_at,
            extras.archived_at,
            rules,
            extras.read_token_sets,
            extras.send_token_sets,
            extras.send_any_topic,
            now
        ],
    )
    .map_err(db_err)?;
    Ok(())
}

/// Reads, changes and writes one connection's extras.
pub fn update(
    conn: &Connection,
    connection_id: &str,
    now: i64,
    change: impl FnOnce(&mut ConnectionExtras) -> Result<(), BrokerError>,
) -> Result<ConnectionExtras, BrokerError> {
    let mut extras = get(conn, connection_id)?;
    change(&mut extras)?;
    put(conn, &extras, now)?;
    Ok(extras)
}

pub fn delete(conn: &Connection, connection_id: &str) -> Result<(), BrokerError> {
    ensure_table(conn)?;
    conn.execute(
        "DELETE FROM broker_connection_extras WHERE connection_id = ?1",
        params![connection_id],
    )
    .map_err(db_err)?;
    Ok(())
}

/// Whether a connection made by the Broker pages is read-only (owner, 2026-11-27): exactly while it
/// holds a read token but no send token. A send token makes it writable; a Pulsar that needs no token at
/// all (auth `none`, e.g. one on this computer) sends with none; a read token alone never makes it
/// writable, so reading and sending stay apart. A JWT row with neither token is not one the pages make:
/// it stays read-only (fail closed). Every send is still prepared and confirmed one by one.
pub fn any_topic_read_only(auth_type: &str, read_token: bool, send_token: bool) -> bool {
    !send_token && (read_token || auth_type != "none")
}

/// The owner's rule (2026-11-27) for every Pulsar saved before it, without adding any again: one that needs no
/// token at all (auth `none`, no read token, no send token, e.g. "Local") sends. Earlier rules left such a row
/// read-only ("writable exactly while a send token is held"), or tied to a Produce allowlist no page edits any
/// more (made before the any-topic flag, or by the older settings page). Run once per launch from
/// `db::apply_schema`, before any command reads a row: each such row becomes writable and may send to any of its
/// topics, as if it had been added again. Rows holding a token are left as they are. Idempotent (a second run
/// changes nothing). Returns how many connections it changed.
pub fn fix_token_less_read_only(conn: &Connection) -> Result<usize, BrokerError> {
    ensure_table(conn)?;
    let mut statement = conn
        .prepare(
            "SELECT c.id FROM broker_connections c
              WHERE c.auth_type = 'none' AND c.secret_handle_id IS NULL
                AND NOT EXISTS (SELECT 1 FROM broker_produce_policies p
                                 WHERE p.connection_id = c.id AND p.produce_secret_handle_id IS NOT NULL)
                AND (c.read_only = 1 OR NOT EXISTS (SELECT 1 FROM broker_connection_extras e
                                                     WHERE e.connection_id = c.id AND e.send_any_topic = 1))",
        )
        .map_err(db_err)?;
    let ids = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(db_err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(db_err)?;
    drop(statement);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
    for id in &ids {
        conn.execute("UPDATE broker_connections SET read_only = 0 WHERE id = ?1", params![id]).map_err(db_err)?;
        update(conn, id, now, |extras| {
            extras.send_any_topic = true;
            Ok(())
        })?;
    }
    Ok(ids.len())
}

/// Masking rules as typed: trimmed, none empty, within the limits.
pub fn checked_rules(rules: Vec<MaskRule>) -> Result<Vec<MaskRule>, BrokerError> {
    if rules.len() > MAX_MASK_RULES {
        return Err(refused(format!("at most {MAX_MASK_RULES} masking rules")));
    }
    rules
        .into_iter()
        .map(|rule| {
            let (text, exact) = match &rule {
                MaskRule::Exact { exact } => (exact.trim(), true),
                MaskRule::Contains { contains } => (contains.trim(), false),
            };
            if text.is_empty() {
                return Err(refused("a masking rule needs a key".to_string()));
            }
            if text.chars().count() > MAX_MASK_KEY_CHARS {
                return Err(refused(format!(
                    "a masking rule's key is at most {MAX_MASK_KEY_CHARS} characters"
                )));
            }
            let text = text.to_string();
            Ok(if exact {
                MaskRule::Exact { exact: text }
            } else {
                MaskRule::Contains { contains: text }
            })
        })
        .collect()
}

fn refused(message: String) -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::Conflict,
        message,
        retryable: false,
    }
}

/// Why this connection takes no send now, if it does not: an archived one
/// never again, a stopped one until it is resumed.
pub fn sending_refusal(extras: &ConnectionExtras) -> Option<(&'static str, &'static str)> {
    if extras.archived_at.is_some() {
        return Some((
            "connectionArchived",
            "This Pulsar is archived: nothing is sent through it.",
        ));
    }
    if extras.stopped_at.is_some() {
        return Some((
            "sendingStopped",
            "Sending is stopped on this Pulsar: nothing is sent until it is resumed.",
        ));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        Connection::open_in_memory().unwrap()
    }

    #[test]
    fn a_connection_with_no_row_is_on_not_archived_with_no_rules() {
        let conn = db();
        let extras = get(&conn, "c1").unwrap();
        assert_eq!(extras, ConnectionExtras::none("c1"));
        assert_eq!(sending_refusal(&extras), None);
        assert!(list(&conn).unwrap().is_empty());
    }

    #[test]
    fn stop_resume_and_archive_are_kept_and_refuse_sending() {
        let conn = db();
        let stopped = update(&conn, "c1", 10, |e| {
            e.stopped_at = Some(10);
            Ok(())
        })
        .unwrap();
        assert_eq!(sending_refusal(&stopped).unwrap().0, "sendingStopped");
        assert_eq!(get(&conn, "c1").unwrap().stopped_at, Some(10));
        let resumed = update(&conn, "c1", 11, |e| {
            e.stopped_at = None;
            Ok(())
        })
        .unwrap();
        assert_eq!(sending_refusal(&resumed), None);
        let archived = update(&conn, "c1", 12, |e| {
            e.archived_at = Some(12);
            Ok(())
        })
        .unwrap();
        assert_eq!(sending_refusal(&archived).unwrap().0, "connectionArchived");
        assert_eq!(list(&conn).unwrap(), vec![archived]);
        delete(&conn, "c1").unwrap();
        assert_eq!(get(&conn, "c1").unwrap(), ConnectionExtras::none("c1"));
    }

    /// A table from before the any-topic column: its rows keep their allowlist.
    #[test]
    fn an_older_table_gains_the_column_with_every_row_off() {
        let conn = db();
        conn.execute_batch(
            "CREATE TABLE broker_connection_extras (
                connection_id    TEXT PRIMARY KEY,
                stopped_at       INTEGER,
                archived_at      INTEGER,
                mask_rules_json  TEXT NOT NULL DEFAULT '[]',
                read_token_sets  INTEGER NOT NULL DEFAULT 0,
                send_token_sets  INTEGER NOT NULL DEFAULT 0,
                updated_at       INTEGER NOT NULL
            );
            INSERT INTO broker_connection_extras (connection_id, send_token_sets, updated_at)
                VALUES ('old', 2, 1);",
        )
        .unwrap();
        let old = get(&conn, "old").unwrap();
        assert!(!old.send_any_topic);
        assert_eq!(old.send_token_sets, 2);
        // Run again (another opener), nothing changes.
        ensure_table(&conn).unwrap();
        let made = update(&conn, "new", 2, |e| {
            e.send_any_topic = true;
            Ok(())
        })
        .unwrap();
        assert!(made.send_any_topic);
        assert_eq!(get(&conn, "new").unwrap(), made);
        assert!(!get(&conn, "old").unwrap().send_any_topic);
    }

    #[test]
    fn rules_round_trip_in_the_wire_shape_the_page_writes() {
        let rules: Vec<MaskRule> =
            serde_json::from_str(r#"[{"exact":"password"},{"contains":"token"}]"#).unwrap();
        let conn = db();
        update(&conn, "c1", 1, |e| {
            e.mask_rules = checked_rules(rules.clone())?;
            Ok(())
        })
        .unwrap();
        let read = get(&conn, "c1").unwrap();
        assert_eq!(read.mask_rules, rules);
        assert_eq!(
            serde_json::to_string(&read.mask_rules).unwrap(),
            r#"[{"exact":"password"},{"contains":"token"}]"#
        );
    }

    #[test]
    fn rules_are_trimmed_and_empty_or_oversized_ones_refused() {
        assert_eq!(
            checked_rules(vec![MaskRule::Exact {
                exact: "  ssn ".into()
            }])
            .unwrap(),
            vec![MaskRule::Exact {
                exact: "ssn".into()
            }]
        );
        assert!(checked_rules(vec![MaskRule::Contains {
            contains: " ".into()
        }])
        .is_err());
        assert!(checked_rules(vec![MaskRule::Exact {
            exact: "x".repeat(129)
        }])
        .is_err());
        let many = (0..65)
            .map(|i| MaskRule::Exact {
                exact: format!("k{i}"),
            })
            .collect();
        assert!(checked_rules(many).is_err());
    }

    #[test]
    fn a_rule_matches_its_key_whatever_the_case() {
        assert!(MaskRule::Exact {
            exact: "Password".into()
        }
        .matches("password"));
        assert!(!MaskRule::Exact {
            exact: "pass".into()
        }
        .matches("password"));
        assert!(MaskRule::Contains {
            contains: "TOKEN".into()
        }
        .matches("x-api-token"));
        assert!(!MaskRule::Contains {
            contains: "token".into()
        }
        .matches("tok"));
    }
}
