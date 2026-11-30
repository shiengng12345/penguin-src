//! The sends ledger the Broker pages read: `broker_send_records` as one row per
//! idempotency key (the key is the record's `request_id`), the identity a send
//! carried, and a person's decision on a send whose outcome is unknown.
//!
//! What the record table does not hold (the identity, its traceparent, the
//! broker's sequence id, the decision, and what Penguin's check found as rule
//! counts) lives in a table of its own, created here on first use, so
//! `broker_send_records` and its migrations stay as they are. No payload, and
//! no place or value the check found, is ever stored here either.
//!
//! A row is in the ledger once its send was admitted: a confirmation was
//! issued for it (`producer_name` is set). A refusal before that is kept in
//! `broker_send_records` as before, but it claims no key and is no ledger row.

use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use crate::broker::send::SendProperty;
use crate::broker::send_check::CheckRecord;
use crate::broker::store::SendRecordRow;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

/// The one identity property every send carries (the Client's request id).
pub const IDENTITY: &str = "x-penguin-id";
pub const MAX_KEY_CHARS: usize = 128;
pub const MAX_PAGE: usize = 200;

fn db_err(e: rusqlite::Error) -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::SourceUnavailable,
        message: e.to_string(),
        retryable: false,
    }
}

fn refused(code: BrokerErrorCode, message: &str) -> BrokerError {
    BrokerError {
        code,
        message: message.to_string(),
        retryable: false,
    }
}

pub fn ensure_table(conn: &Connection) -> Result<(), BrokerError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS broker_send_ledger_extras (
            request_id       TEXT PRIMARY KEY,
            identity_id      TEXT,
            identity_source  TEXT,
            traceparent      TEXT,
            token_version    INTEGER,
            sequence_id      TEXT,
            resolution       TEXT,
            resolved_at      INTEGER
        );",
    )
    .map_err(db_err)?;
    // A table from before these columns gains them; its rows keep what they had.
    let columns = conn
        .prepare("SELECT name FROM pragma_table_info('broker_send_ledger_extras')")
        .and_then(|mut statement| {
            statement
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()
        })
        .map_err(db_err)?;
    for column in ["check_json", "verified_json", "dead_letter_json", "partition_recorded"] {
        if columns.iter().any(|name| name == column) {
            continue;
        }
        if let Err(error) = conn.execute(
            &format!("ALTER TABLE broker_send_ledger_extras ADD COLUMN {column} TEXT"),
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

// --- identity -------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum IdentitySource {
    User,
    Auto,
}

/// The identity a send carried, as it went out, and who filled it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SentIdentity {
    pub id: String,
    pub source: IdentitySource,
}

/// `penguin-<UUIDv7>`, the Client's request id form.
pub fn fresh_id(now_ms: i64) -> String {
    let mut bytes = *uuid::Uuid::new_v4().as_bytes();
    let time = (now_ms.max(0) as u64).to_be_bytes();
    bytes[..6].copy_from_slice(&time[2..]);
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!("penguin-{}", uuid::Uuid::from_bytes(bytes))
}

/// Puts the identity on `properties`. With `stored` (the same key again) the
/// stored value goes, whatever this request filled, so the same send is the
/// same bytes. Otherwise a non-empty value the person filled stays, an empty
/// row goes, and a fresh id is added. Two rows naming it are refused.
pub fn stamp_identity(
    properties: &mut Vec<SendProperty>,
    stored: Option<&SentIdentity>,
    fresh: impl FnOnce() -> String,
) -> Result<SentIdentity, &'static str> {
    let mut filled: Option<String> = None;
    let mut named = false;
    let mut kept = Vec::with_capacity(properties.len() + 1);
    for property in std::mem::take(properties) {
        if !property.key.eq_ignore_ascii_case(IDENTITY) {
            kept.push(property);
            continue;
        }
        if named {
            return Err("property `x-penguin-id` appears twice");
        }
        named = true;
        if !property.value.is_empty() {
            filled = Some(property.value);
        }
    }
    let identity = stored.cloned().unwrap_or_else(|| match filled {
        Some(id) => SentIdentity {
            id,
            source: IdentitySource::User,
        },
        None => SentIdentity {
            id: fresh(),
            source: IdentitySource::Auto,
        },
    });
    // At the end under its own spelling, as the reference's stamp does (`identity.rs` `kept.extend`).
    kept.push(SendProperty {
        key: IDENTITY.to_string(),
        value: identity.id.clone(),
    });
    *properties = kept;
    Ok(identity)
}

/// The `traceparent` property a person added, if any.
pub fn traceparent_of(properties: &[SendProperty]) -> Option<String> {
    properties
        .iter()
        .find(|property| property.key.eq_ignore_ascii_case("traceparent"))
        .map(|property| property.value.clone())
}

/// An idempotency key as the pages make it (a UUIDv7) or as a person types it.
pub fn valid_key(key: &str) -> Result<(), &'static str> {
    if key.is_empty() || key.chars().count() > MAX_KEY_CHARS {
        return Err("idempotency key must be 1..=128 characters");
    }
    if key.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("idempotency key must not contain whitespace or control characters");
    }
    Ok(())
}

// --- what the same key again means --------------------------------------------------------------

/// A record that was admitted: a confirmation was issued for it.
pub fn admitted(record: &SendRecordRow) -> bool {
    record.producer_name.is_some()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyDecision {
    /// No ledger row holds the key (or only a refusal did): record and send.
    Fresh,
    /// Its row never sent anything: the same row goes again, with a new confirmation.
    Readmit,
    /// Sent already under this key: answer with that row, send nothing.
    Replay,
    /// Refused, with nothing sent: a code the pages know and its words.
    Refuse(&'static str, &'static str),
}

pub const KEY_ON_OTHER_CONNECTION: &str =
    "this idempotency key was already used on another connection";
pub const KEY_CONTENT_CONFLICT: &str =
    "this idempotency key was already used for a different message";
pub const ALREADY_SENDING: &str = "this message is being sent";
pub const OUTCOME_UNKNOWN: &str = "this message may already have been sent; a person decides, and it is never sent again automatically";

/// The rule for a key that is already in the table. An UNKNOWN is never sent
/// again by itself; a row that never left may go again under the same bytes.
pub fn decide(
    existing: Option<&SendRecordRow>,
    connection_id: &str,
    topic: (&str, &str, &str, bool),
    fingerprint: &str,
    now_ms: i64,
) -> KeyDecision {
    let Some(existing) = existing.filter(|record| admitted(record)) else {
        return KeyDecision::Fresh;
    };
    if existing.connection_id != connection_id {
        return KeyDecision::Refuse("KEY_ON_OTHER_CONNECTION", KEY_ON_OTHER_CONNECTION);
    }
    let same_topic = (
        existing.tenant.as_str(),
        existing.namespace.as_str(),
        existing.topic.as_str(),
        existing.persistent,
    ) == topic;
    if !same_topic || existing.request_fingerprint != fingerprint {
        return KeyDecision::Refuse("KEY_CONTENT_CONFLICT", KEY_CONTENT_CONFLICT);
    }
    // Decided from the ledger state, so the same key is answered as the ledger and the banner show it.
    match state_of(existing, now_ms) {
        "ACKED" => KeyDecision::Replay,
        // Sending, or a confirmation still standing (a press under way between prepare and execute).
        "SENDING" => KeyDecision::Refuse("ALREADY_SENDING", ALREADY_SENDING),
        "UNKNOWN" => KeyDecision::Refuse("OUTCOME_UNKNOWN", OUTCOME_UNKNOWN),
        // Rejected, cancelled, or a confirmation that expired unused: nothing left. The new confirmation
        // replaces the old one, which can then claim nothing.
        _ => KeyDecision::Readmit,
    }
}

fn expired(record: &SendRecordRow, now_ms: i64) -> bool {
    record
        .confirmation_expires_at
        .is_none_or(|expires| now_ms >= expires)
}

// --- the extras ----------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LedgerExtras {
    pub identity: Option<SentIdentity>,
    pub traceparent: Option<String>,
    /// Which save of the send token it went with (`connection_extras`); none without a token.
    pub token_version: Option<i64>,
    pub sequence_id: Option<String>,
    pub resolution: Option<String>,
    pub resolved_at: Option<i64>,
    pub check: Option<CheckRecord>,
    /// What a read-only 核对 of an UNKNOWN found (`journey`); never the person's decision.
    pub verified: Option<crate::broker::journey::VerifyRecord>,
    /// What the last look in the dead-letter topics found (`journey`).
    pub dead_letter: Option<crate::broker::journey::DeadLetterRecord>,
    /// The receipt was written by the send path that keeps a one-partition topic's partition: a null partition then
    /// means the topic has none. An older row's null means only that it was not kept.
    pub partition_recorded: bool,
}

fn extras_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<LedgerExtras> {
    let id: Option<String> = row.get("identity_id")?;
    let source: Option<String> = row.get("identity_source")?;
    Ok(LedgerExtras {
        // A send recorded before the ledger existed carries none.
        identity: id.map(|id| SentIdentity {
            id,
            source: if source.as_deref() == Some("user") {
                IdentitySource::User
            } else {
                IdentitySource::Auto
            },
        }),
        traceparent: row.get("traceparent")?,
        token_version: row.get("token_version")?,
        sequence_id: row.get("sequence_id")?,
        resolution: row.get("resolution")?,
        resolved_at: row.get("resolved_at")?,
        // Penguin writes it; one it cannot read shows as none rather than hiding the send.
        check: row
            .get::<_, Option<String>>("check_json")?
            .and_then(|json| serde_json::from_str(&json).ok()),
        verified: row
            .get::<_, Option<String>>("verified_json")?
            .and_then(|json| serde_json::from_str(&json).ok()),
        dead_letter: row
            .get::<_, Option<String>>("dead_letter_json")?
            .and_then(|json| serde_json::from_str(&json).ok()),
        partition_recorded: row.get::<_, Option<String>>("partition_recorded")?.is_some(),
    })
}

pub fn get(conn: &Connection, request_id: &str) -> Result<LedgerExtras, BrokerError> {
    ensure_table(conn)?;
    Ok(conn
        .query_row(
            "SELECT * FROM broker_send_ledger_extras WHERE request_id = ?1",
            params![request_id],
            extras_from_row,
        )
        .optional()
        .map_err(db_err)?
        .unwrap_or_default())
}

/// What an admitted send carried. A row admitted again keeps no old outcome.
pub fn put_identity(
    conn: &Connection,
    request_id: &str,
    identity: &SentIdentity,
    traceparent: Option<&str>,
    token_version: Option<i64>,
) -> Result<(), BrokerError> {
    ensure_table(conn)?;
    let source = match identity.source {
        IdentitySource::User => "user",
        IdentitySource::Auto => "auto",
    };
    conn.execute(
        "INSERT INTO broker_send_ledger_extras (request_id, identity_id, identity_source, traceparent, token_version)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(request_id) DO UPDATE SET
            identity_id=excluded.identity_id, identity_source=excluded.identity_source,
            traceparent=excluded.traceparent, token_version=excluded.token_version,
            sequence_id=NULL, resolution=NULL, resolved_at=NULL",
        params![request_id, identity.id, source, traceparent, token_version],
    )
    .map(|_| ())
    .map_err(db_err)
}

/// What the check found on an admitted send (written with its identity, in the same transaction).
pub fn put_check(
    conn: &Connection,
    request_id: &str,
    check: &CheckRecord,
) -> Result<(), BrokerError> {
    ensure_table(conn)?;
    let json = serde_json::to_string(check)
        .map_err(|e| refused(BrokerErrorCode::MalformedResponse, &e.to_string()))?;
    conn.execute(
        "INSERT INTO broker_send_ledger_extras (request_id, check_json) VALUES (?1, ?2)
         ON CONFLICT(request_id) DO UPDATE SET check_json = excluded.check_json",
        params![request_id, json],
    )
    .map(|_| ())
    .map_err(db_err)
}

/// A send's warnings were looked at: the owner allowed it (the owner's Allow is the acknowledgement, spec §1.1). Admitted
/// without `asIs`, every finding it records is a warning; one sent as it is recorded its own acknowledgement.
pub fn ack_warnings(conn: &Connection, request_id: &str) -> Result<(), BrokerError> {
    let Some(mut check) = get(conn, request_id)?.check else {
        return Ok(());
    };
    if check.rules.is_empty() || check.as_is || check.warnings_acked {
        return Ok(());
    }
    check.warnings_acked = true;
    put_check(conn, request_id, &check)
}

/// The receipt's sequence id, written with the receipt: it also marks the row's partition as kept (see
/// `LedgerExtras::partition_recorded`).
pub fn put_sequence_id(
    conn: &Connection,
    request_id: &str,
    sequence_id: u64,
) -> Result<(), BrokerError> {
    ensure_table(conn)?;
    conn.execute(
        "UPDATE broker_send_ledger_extras SET sequence_id = ?2, partition_recorded = '1' WHERE request_id = ?1",
        params![request_id, sequence_id.to_string()],
    )
    .map(|_| ())
    .map_err(db_err)
}

/// Writes one evidence column as JSON (an insert for a row from before the ledger's extras).
fn put_json(conn: &Connection, request_id: &str, column: &str, value: &impl Serialize) -> Result<(), BrokerError> {
    ensure_table(conn)?;
    let json = serde_json::to_string(value)
        .map_err(|e| refused(BrokerErrorCode::MalformedResponse, &e.to_string()))?;
    conn.execute(
        &format!(
            "INSERT INTO broker_send_ledger_extras (request_id, {column}) VALUES (?1, ?2)
             ON CONFLICT(request_id) DO UPDATE SET {column} = excluded.{column}"
        ),
        params![request_id, json],
    )
    .map(|_| ())
    .map_err(db_err)
}

/// What a read-only 核对 found. Only this column: the state and the decision stay as they are.
pub fn put_verified(
    conn: &Connection,
    request_id: &str,
    record: &crate::broker::journey::VerifyRecord,
) -> Result<(), BrokerError> {
    put_json(conn, request_id, "verified_json", record)
}

/// What the last look in the dead-letter topics found.
pub fn put_dead_letter(
    conn: &Connection,
    request_id: &str,
    record: &crate::broker::journey::DeadLetterRecord,
) -> Result<(), BrokerError> {
    put_json(conn, request_id, "dead_letter_json", record)
}

// --- the rows the pages read ----------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Resolution {
    ConfirmedSent,
    Abandoned,
}

impl Resolution {
    fn wire(self) -> &'static str {
        match self {
            Resolution::ConfirmedSent => "CONFIRMED_SENT",
            Resolution::Abandoned => "ABANDONED",
        }
    }
}

/// One ledger row, Rule 0 of `exact-number-ipc`: every number is an epoch-ms,
/// a length or a version; the broker's 64-bit ids stay inside `message_id`
/// and `sequence_id` as text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendLedgerRow {
    pub request_id: String,
    /// `ACKED`, `SENDING`, `UNKNOWN` or `NOT_SENT`.
    pub state: String,
    pub connection_id: String,
    pub config_version: i64,
    pub topic: String,
    pub payload_length: i64,
    pub payload_sha256: String,
    pub message_id: Option<String>,
    pub partition: Option<i64>,
    pub producer_name: Option<String>,
    pub sequence_id: Option<String>,
    pub token_version: Option<i64>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub identity: Option<SentIdentity>,
    pub traceparent: Option<String>,
    pub resolution: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    /// What Penguin's check found on it, as counts (`CheckRecord`): no pointer and no value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<CheckRecord>,
    /// False on a row written before Penguin kept a one-partition topic's partition: its null partition is "not
    /// recorded", never partition 0.
    #[serde(default)]
    pub partition_recorded: bool,
}

/// The ledger's state of a record. An unexpired confirmation is a send under way.
pub fn state_of(record: &SendRecordRow, now_ms: i64) -> &'static str {
    match record.status.as_str() {
        "accepted" => "ACKED",
        "sending" => "SENDING",
        "unknownOutcome" => "UNKNOWN",
        "awaitingConfirmation" if !expired(record, now_ms) => "SENDING",
        _ => "NOT_SENT",
    }
}

fn full_topic(record: &SendRecordRow) -> String {
    format!(
        "{}://{}/{}/{}",
        if record.persistent {
            "persistent"
        } else {
            "non-persistent"
        },
        record.tenant,
        record.namespace,
        record.topic
    )
}

pub fn row_of(record: SendRecordRow, extras: LedgerExtras, now_ms: i64) -> SendLedgerRow {
    let state = state_of(&record, now_ms).to_string();
    let topic = full_topic(&record);
    let updated_at = extras
        .resolved_at
        .or(record.ended_at)
        .or(record.started_at)
        .unwrap_or(record.created_at);
    SendLedgerRow {
        request_id: record.request_id,
        state,
        connection_id: record.connection_id,
        config_version: record.config_version,
        topic,
        payload_length: record.payload_length,
        payload_sha256: record.payload_sha256,
        message_id: record.message_id,
        partition: record.partition_id,
        producer_name: record.producer_name,
        sequence_id: extras.sequence_id,
        token_version: extras.token_version,
        error_code: record.error_code,
        error_message: record.error_message,
        identity: extras.identity,
        traceparent: extras.traceparent,
        resolution: extras.resolution,
        created_at: record.created_at,
        updated_at,
        check: extras.check,
        partition_recorded: extras.partition_recorded,
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SendLedgerQuery {
    #[serde(default)]
    pub state: Option<String>,
    /// Only rows nobody has decided (an UNKNOWN's resolution is empty).
    #[serde(default)]
    pub undecided: Option<bool>,
    #[serde(default)]
    pub connection_id: Option<String>,
    #[serde(default)]
    pub topic: Option<String>,
    /// The `request_id` of the last row of the page before.
    #[serde(default)]
    pub after: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendLedgerPage {
    pub items: Vec<SendLedgerRow>,
    pub next_after: Option<String>,
}

const TOPIC_SQL: &str = "(CASE r.persistent WHEN 0 THEN 'non-persistent://' ELSE 'persistent://' END) || r.tenant || '/' || r.namespace || '/' || r.topic";

/// The SQL for a ledger state; `?1` is now.
fn state_sql(state: &str) -> Result<&'static str, BrokerError> {
    Ok(match state {
        "ACKED" => "r.status = 'accepted'",
        "UNKNOWN" => "r.status = 'unknownOutcome'",
        "SENDING" => "(r.status = 'sending' OR (r.status = 'awaitingConfirmation' AND r.confirmation_expires_at > ?1))",
        "NOT_SENT" => "(r.status NOT IN ('accepted', 'unknownOutcome', 'sending') AND NOT (r.status = 'awaitingConfirmation' AND r.confirmation_expires_at > ?1))",
        // A row a later attempt voided: Penguin's ledger has none.
        "VOIDED" => "0",
        _ => {
            return Err(refused(
                BrokerErrorCode::NotSupportedHere,
                "unknown send state",
            ))
        }
    })
}

/// Newest first, `limit` at a time; `next_after` names the last row when more follow.
pub fn list(
    conn: &Connection,
    query: &SendLedgerQuery,
    now_ms: i64,
) -> Result<SendLedgerPage, BrokerError> {
    ensure_table(conn)?;
    let limit = query.limit.unwrap_or(50).clamp(1, MAX_PAGE);
    let mut clauses = vec!["r.producer_name IS NOT NULL".to_string()];
    let mut values: Vec<rusqlite::types::Value> = vec![now_ms.into()];
    if let Some(state) = query.state.as_deref() {
        clauses.push(state_sql(state)?.to_string());
    }
    if query.undecided == Some(true) {
        clauses.push("x.resolution IS NULL".into());
    }
    if let Some(connection_id) = &query.connection_id {
        values.push(connection_id.clone().into());
        clauses.push(format!("r.connection_id = ?{}", values.len()));
    }
    if let Some(topic) = &query.topic {
        values.push(topic.clone().into());
        clauses.push(format!("{TOPIC_SQL} = ?{}", values.len()));
    }
    if let Some(after) = &query.after {
        let Some(created_at) = conn
            .query_row(
                "SELECT created_at FROM broker_send_records WHERE request_id = ?1",
                params![after],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(db_err)?
        else {
            return Err(refused(
                BrokerErrorCode::NotFound,
                "the page this continues from is no longer in the ledger",
            ));
        };
        values.push(created_at.into());
        values.push(after.clone().into());
        clauses.push(format!(
            "(r.created_at < ?{c} OR (r.created_at = ?{c} AND r.request_id < ?{i}))",
            c = values.len() - 1,
            i = values.len()
        ));
    }
    values.push(((limit + 1) as i64).into());
    let sql = format!(
        "SELECT r.request_id FROM broker_send_records r
         LEFT JOIN broker_send_ledger_extras x ON x.request_id = r.request_id
         WHERE {} ORDER BY r.created_at DESC, r.request_id DESC LIMIT ?{}",
        clauses.join(" AND "),
        values.len()
    );
    let mut statement = conn.prepare(&sql).map_err(db_err)?;
    let mut ids = statement
        .query_map(rusqlite::params_from_iter(values), |row| {
            row.get::<_, String>(0)
        })
        .map_err(db_err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(db_err)?;
    let more = ids.len() > limit;
    ids.truncate(limit);
    let mut items = Vec::with_capacity(ids.len());
    for id in &ids {
        if let Some(row) = get_row(conn, id, now_ms)? {
            items.push(row);
        }
    }
    let next_after = more.then(|| ids.last().cloned()).flatten();
    Ok(SendLedgerPage { items, next_after })
}

/// One ledger row; `None` for a key the ledger does not hold.
pub fn get_row(
    conn: &Connection,
    request_id: &str,
    now_ms: i64,
) -> Result<Option<SendLedgerRow>, BrokerError> {
    let Some(record) = crate::broker::store::get_send_record(conn, request_id)? else {
        return Ok(None);
    };
    if !admitted(&record) {
        return Ok(None);
    }
    let extras = get(conn, request_id)?;
    Ok(Some(row_of(record, extras, now_ms)))
}

/// A person's decision on an UNKNOWN, written once. It sends nothing.
pub fn resolve(
    conn: &Connection,
    request_id: &str,
    resolution: Resolution,
    now_ms: i64,
) -> Result<SendLedgerRow, BrokerError> {
    ensure_table(conn)?;
    let Some(record) = crate::broker::store::get_send_record(conn, request_id)?.filter(admitted)
    else {
        return Err(refused(
            BrokerErrorCode::NotFound,
            "this send is not in the ledger",
        ));
    };
    if record.status != "unknownOutcome" {
        return Err(refused(
            BrokerErrorCode::Conflict,
            "only a send whose result is unknown can be resolved",
        ));
    }
    // A send from before the ledger has no extras row yet; the guard makes a second decision change nothing.
    let changed = conn
        .execute(
            "INSERT INTO broker_send_ledger_extras (request_id, resolution, resolved_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(request_id) DO UPDATE SET resolution = excluded.resolution, resolved_at = excluded.resolved_at
             WHERE broker_send_ledger_extras.resolution IS NULL",
            params![request_id, resolution.wire(), now_ms],
        )
        .map_err(db_err)?;
    if changed != 1 {
        return Err(refused(
            BrokerErrorCode::Conflict,
            "this send was already resolved",
        ));
    }
    get_row(conn, request_id, now_ms)?
        .ok_or_else(|| refused(BrokerErrorCode::NotFound, "this send is not in the ledger"))
}

/// For each followed message, the row that sent it: the same position (`ledger:entry`, either id form), and the
/// same partition when both name one (a send to a one-partition topic's parent is kept without one). `None` when
/// none of `rows` sent it; a receipt is never made up.
pub fn receipts_for<'a>(
    rows: &'a [SendLedgerRow],
    messages: &[crate::broker::queue::FollowedMessage],
) -> Vec<Option<&'a SendLedgerRow>> {
    let at = |id: &str, partition: Option<u32>| {
        crate::broker::queue::parse_message_id(id).map(|(p, own)| ((p.ledger_id, p.entry_id), partition.or(own)))
    };
    messages
        .iter()
        .map(|m| {
            let (position, partition) = at(&m.message_id, m.partition)?;
            rows.iter().find(|row| {
                let row_partition = row.partition.and_then(|p| u32::try_from(p).ok());
                row.message_id.as_deref().and_then(|id| at(id, row_partition)).is_some_and(|(p, part)| {
                    p == position && (partition.is_none() || part.is_none() || part == partition)
                })
            })
        })
        .collect()
}

#[cfg(test)]
#[path = "send_ledger_tests.rs"]
mod tests;
