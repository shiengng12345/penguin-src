//! 告警推送's SQLite tables in the product database: the rules, what each rule did about each firing of an alert
//! (so nothing is sent twice, across restarts too), the alerts Penguin saw firing, a bounded delivery log per rule,
//! and when Penguin last read Grafana.
use std::collections::BTreeMap;

use rusqlite::{params, Connection, OptionalExtension};

use super::{LogEntry, Rule, RuleDetail, Snap};
use crate::ai_bridge::BridgeError;

/// At most this many rules (a guard, far above real use).
pub const MAX_RULES: i64 = 100;
/// The newest this many delivery log lines are kept per rule.
pub const KEEP_LOG: i64 = 50;

const SCHEMA: &str = r#"
    CREATE TABLE IF NOT EXISTS grafana_push_rules (
        id          TEXT PRIMARY KEY,
        payload     TEXT NOT NULL,
        revision    INTEGER NOT NULL,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
    );
    -- One row per rule × firing (fingerprint + startsAt). status: held, retry, sent, unknown, failed, old.
    CREATE TABLE IF NOT EXISTS grafana_push_state (
        rule_id      TEXT NOT NULL,
        fingerprint  TEXT NOT NULL,
        starts_at    TEXT NOT NULL,
        status       TEXT NOT NULL,
        attempts     INTEGER NOT NULL,
        last_sent_at INTEGER NOT NULL,
        PRIMARY KEY (rule_id, fingerprint, starts_at)
    );
    -- Every alert seen firing until it resolves. is_new: first seen after Penguin started watching (not at a baseline).
    CREATE TABLE IF NOT EXISTS grafana_push_seen (
        fingerprint   TEXT PRIMARY KEY,
        starts_at     TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        is_new        INTEGER NOT NULL,
        missing       INTEGER NOT NULL,
        snapshot      TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS grafana_push_log (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        rule_id  TEXT NOT NULL,
        at       INTEGER NOT NULL,
        alert    TEXT NOT NULL,
        outcome  TEXT NOT NULL,
        error    TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_grafana_push_log_rule ON grafana_push_log(rule_id, id DESC);
    -- 静音 1 小时 (a button on the card): this rule sends nothing about this alert until then. Penguin's own state only:
    -- nothing is written to Grafana.
    CREATE TABLE IF NOT EXISTS grafana_push_mutes (
        rule_id      TEXT NOT NULL,
        fingerprint  TEXT NOT NULL,
        until        INTEGER NOT NULL,
        by           TEXT NOT NULL,
        PRIMARY KEY (rule_id, fingerprint)
    );
    CREATE TABLE IF NOT EXISTS grafana_push_meta (
        key    TEXT PRIMARY KEY,
        value  INTEGER NOT NULL
    );
"#;

/// Creates the tables (idempotent); `db::apply_schema` runs it on every open.
pub fn apply_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(SCHEMA).map_err(|e| e.to_string())
}

fn db(e: rusqlite::Error) -> BridgeError {
    BridgeError::internal(format!("alert push database: {e}"))
}

// --- rules -----------------------------------------------------------------------------------

fn detail(id: String, payload: String, revision: i64, created_at: i64, updated_at: i64) -> Result<RuleDetail, BridgeError> {
    let rule: Rule = serde_json::from_str(&payload).map_err(|e| BridgeError::internal(format!("push rule {id}: stored settings unreadable: {e}")))?;
    Ok(RuleDetail { id, rule, revision, created_at, updated_at })
}

pub fn rules(conn: &Connection) -> Result<Vec<RuleDetail>, BridgeError> {
    let mut stmt = conn.prepare("SELECT id, payload, revision, created_at, updated_at FROM grafana_push_rules ORDER BY created_at, id").map_err(db)?;
    let rows = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
        .map_err(db)?
        .collect::<Result<Vec<(String, String, i64, i64, i64)>, _>>()
        .map_err(db)?;
    rows.into_iter().map(|(a, b, c, d, e)| detail(a, b, c, d, e)).collect()
}

pub fn rule(conn: &Connection, id: &str) -> Result<Option<RuleDetail>, BridgeError> {
    let row = conn
        .query_row("SELECT id, payload, revision, created_at, updated_at FROM grafana_push_rules WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
        .optional()
        .map_err(db)?;
    row.map(|(a, b, c, d, e)| detail(a, b, c, d, e)).transpose()
}

pub fn count(conn: &Connection) -> Result<i64, BridgeError> {
    conn.query_row("SELECT COUNT(*) FROM grafana_push_rules", [], |r| r.get(0)).map_err(db)
}

fn payload(rule: &Rule) -> Result<String, BridgeError> {
    serde_json::to_string(rule).map_err(|e| BridgeError::internal(e.to_string()))
}

pub fn insert(conn: &Connection, id: &str, rule: &Rule, revision: i64, at: i64) -> Result<(), BridgeError> {
    conn.execute(
        "INSERT INTO grafana_push_rules (id, payload, revision, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
        params![id, payload(rule)?, revision, at],
    )
    .map_err(db)?;
    Ok(())
}

/// Writes `rule` over the one at `revision`; false: it is not at that revision (or gone).
pub fn update(conn: &Connection, id: &str, revision: i64, rule: &Rule, at: i64) -> Result<bool, BridgeError> {
    let changed = conn
        .execute("UPDATE grafana_push_rules SET payload = ?3, revision = revision + 1, updated_at = ?4 WHERE id = ?1 AND revision = ?2", params![id, revision, payload(rule)?, at])
        .map_err(db)?;
    Ok(changed > 0)
}

/// Deletes the rule at `revision` with its states and log; false: not at that revision (or gone).
pub fn delete(conn: &mut Connection, id: &str, revision: i64) -> Result<bool, BridgeError> {
    let tx = conn.transaction().map_err(db)?;
    if tx.execute("DELETE FROM grafana_push_rules WHERE id = ?1 AND revision = ?2", params![id, revision]).map_err(db)? == 0 {
        return Ok(false);
    }
    tx.execute("DELETE FROM grafana_push_state WHERE rule_id = ?1", [id]).map_err(db)?;
    tx.execute("DELETE FROM grafana_push_log WHERE rule_id = ?1", [id]).map_err(db)?;
    tx.commit().map_err(db)?;
    Ok(true)
}

// --- what each rule did about each firing ---------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct State {
    pub rule_id: String,
    pub fingerprint: String,
    pub starts_at: String,
    pub status: String,
    pub attempts: i64,
    pub last_sent_at: i64,
}

fn read_state(r: &rusqlite::Row) -> rusqlite::Result<State> {
    Ok(State { rule_id: r.get(0)?, fingerprint: r.get(1)?, starts_at: r.get(2)?, status: r.get(3)?, attempts: r.get(4)?, last_sent_at: r.get(5)? })
}

const STATE_COLUMNS: &str = "rule_id, fingerprint, starts_at, status, attempts, last_sent_at";

pub fn state(conn: &Connection, rule_id: &str, fingerprint: &str, starts_at: &str) -> Result<Option<State>, BridgeError> {
    conn.query_row(
        &format!("SELECT {STATE_COLUMNS} FROM grafana_push_state WHERE rule_id = ?1 AND fingerprint = ?2 AND starts_at = ?3"),
        params![rule_id, fingerprint, starts_at],
        read_state,
    )
    .optional()
    .map_err(db)
}

pub fn states_of(conn: &Connection, fingerprint: &str) -> Result<Vec<State>, BridgeError> {
    let mut stmt = conn.prepare(&format!("SELECT {STATE_COLUMNS} FROM grafana_push_state WHERE fingerprint = ?1 ORDER BY rule_id")).map_err(db)?;
    let rows = stmt.query_map([fingerprint], read_state).map_err(db)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(db)
}

pub fn put_state(conn: &Connection, s: &State) -> Result<(), BridgeError> {
    conn.execute(
        "INSERT INTO grafana_push_state (rule_id, fingerprint, starts_at, status, attempts, last_sent_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(rule_id, fingerprint, starts_at) DO UPDATE SET status = excluded.status, attempts = excluded.attempts, last_sent_at = excluded.last_sent_at",
        params![s.rule_id, s.fingerprint, s.starts_at, s.status, s.attempts, s.last_sent_at],
    )
    .map_err(db)?;
    Ok(())
}

/// The states of an alert's earlier firings (it fired again under the same fingerprint).
pub fn drop_other_firings(conn: &Connection, fingerprint: &str, starts_at: &str) -> Result<(), BridgeError> {
    conn.execute("DELETE FROM grafana_push_state WHERE fingerprint = ?1 AND starts_at <> ?2", params![fingerprint, starts_at]).map_err(db)?;
    Ok(())
}

// --- alerts seen firing ---------------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct Seen {
    pub fingerprint: String,
    pub starts_at: String,
    pub first_seen_at: i64,
    pub is_new: bool,
    pub missing: i64,
    pub snap: Snap,
}

pub fn seen(conn: &Connection) -> Result<BTreeMap<String, Seen>, BridgeError> {
    let mut stmt = conn.prepare("SELECT fingerprint, starts_at, first_seen_at, is_new, missing, snapshot FROM grafana_push_seen").map_err(db)?;
    let rows = stmt
        .query_map([], |r| {
            let snapshot: String = r.get(5)?;
            Ok(Seen {
                fingerprint: r.get(0)?,
                starts_at: r.get(1)?,
                first_seen_at: r.get(2)?,
                is_new: r.get::<_, i64>(3)? != 0,
                missing: r.get(4)?,
                snap: serde_json::from_str(&snapshot).unwrap_or_default(),
            })
        })
        .map_err(db)?;
    Ok(rows.collect::<Result<Vec<_>, _>>().map_err(db)?.into_iter().map(|s| (s.fingerprint.clone(), s)).collect())
}

pub fn put_seen(conn: &Connection, s: &Seen) -> Result<(), BridgeError> {
    let snapshot = serde_json::to_string(&s.snap).map_err(|e| BridgeError::internal(e.to_string()))?;
    conn.execute(
        "INSERT INTO grafana_push_seen (fingerprint, starts_at, first_seen_at, is_new, missing, snapshot) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(fingerprint) DO UPDATE SET starts_at = excluded.starts_at, first_seen_at = excluded.first_seen_at, is_new = excluded.is_new,
         missing = excluded.missing, snapshot = excluded.snapshot",
        params![s.fingerprint, s.starts_at, s.first_seen_at, i64::from(s.is_new), s.missing, snapshot],
    )
    .map_err(db)?;
    Ok(())
}

/// An alert gone from Grafana's list: its row and every rule's state of it.
pub fn forget(conn: &Connection, fingerprint: &str) -> Result<(), BridgeError> {
    conn.execute("DELETE FROM grafana_push_seen WHERE fingerprint = ?1", [fingerprint]).map_err(db)?;
    conn.execute("DELETE FROM grafana_push_state WHERE fingerprint = ?1", [fingerprint]).map_err(db)?;
    Ok(())
}

// --- the delivery log -----------------------------------------------------------------------------------

pub fn log(conn: &Connection, rule_id: &str, at: i64, alert: &str, outcome: &str, error: Option<&BridgeError>) -> Result<(), BridgeError> {
    let error = error.map(|e| serde_json::to_string(e).unwrap_or_default());
    let alert: String = alert.chars().take(200).collect();
    conn.execute("INSERT INTO grafana_push_log (rule_id, at, alert, outcome, error) VALUES (?1, ?2, ?3, ?4, ?5)", params![rule_id, at, alert, outcome, error]).map_err(db)?;
    conn.execute(
        "DELETE FROM grafana_push_log WHERE rule_id = ?1 AND id NOT IN (SELECT id FROM grafana_push_log WHERE rule_id = ?1 ORDER BY id DESC LIMIT ?2)",
        params![rule_id, KEEP_LOG],
    )
    .map_err(db)?;
    Ok(())
}

/// Newest first.
pub fn log_of(conn: &Connection, rule_id: &str) -> Result<Vec<LogEntry>, BridgeError> {
    let mut stmt = conn.prepare("SELECT id, at, alert, outcome, error FROM grafana_push_log WHERE rule_id = ?1 ORDER BY id DESC LIMIT ?2").map_err(db)?;
    let rows = stmt
        .query_map(params![rule_id, KEEP_LOG], |r| {
            Ok(LogEntry { id: r.get(0)?, at: r.get(1)?, alert: r.get(2)?, outcome: r.get(3)?, error: r.get::<_, Option<String>>(4)?.and_then(|t| serde_json::from_str(&t).ok()) })
        })
        .map_err(db)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(db)
}

pub fn sent_since(conn: &Connection, rule_id: &str, since: i64) -> Result<i64, BridgeError> {
    conn.query_row("SELECT COUNT(*) FROM grafana_push_log WHERE rule_id = ?1 AND outcome = 'sent' AND at >= ?2", params![rule_id, since], |r| r.get(0)).map_err(db)
}

// --- when Penguin last read Grafana ---------------------------------------------------------------------

pub fn meta(conn: &Connection, key: &str) -> Result<Option<i64>, BridgeError> {
    conn.query_row("SELECT value FROM grafana_push_meta WHERE key = ?1", [key], |r| r.get(0)).optional().map_err(db)
}

pub fn set_meta(conn: &Connection, key: &str, value: i64) -> Result<(), BridgeError> {
    conn.execute("INSERT INTO grafana_push_meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value", params![key, value]).map_err(db)?;
    Ok(())
}

// --- 静音 -------------------------------------------------------------------------------------

pub fn mute(conn: &Connection, rule_id: &str, fingerprint: &str, until: i64, by: &str) -> Result<(), BridgeError> {
    conn.execute(
        "INSERT INTO grafana_push_mutes (rule_id, fingerprint, until, by) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(rule_id, fingerprint) DO UPDATE SET until = excluded.until, by = excluded.by",
        params![rule_id, fingerprint, until, by],
    )
    .map_err(db)?;
    Ok(())
}

/// Whether this rule is muted for this alert at `now` (a mute past its time is dropped).
pub fn muted(conn: &Connection, rule_id: &str, fingerprint: &str, now: i64) -> Result<bool, BridgeError> {
    conn.execute("DELETE FROM grafana_push_mutes WHERE until <= ?1", [now]).map_err(db)?;
    conn.query_row("SELECT EXISTS(SELECT 1 FROM grafana_push_mutes WHERE rule_id = ?1 AND fingerprint = ?2)", params![rule_id, fingerprint], |r| r.get(0)).map_err(db)
}
