//! The bots' SQLite tables in the product database: the bots (credentials in plain text, the owner's decision of
//! 2026-11-24, as Settings › 连接与凭据 shows them), the message templates, and a bounded delivery history.
use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use super::chat::{Command, CommandDetail, Confirm};
use super::{BotDetail, BotSummary, Config, HistoryEntry, LastSent, LastTest, Step, Tally, Template};
use crate::ai_bridge::BridgeError;

/// The newest this many history rows are kept (all bots together).
pub const MAX_HISTORY: i64 = 2000;
/// At most this many bots and templates (a guard, far above real use).
pub const MAX_BOTS: i64 = 200;
pub const MAX_TEMPLATES: i64 = 500;

const SCHEMA: &str = r#"
    CREATE TABLE IF NOT EXISTS bots (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        kind        TEXT NOT NULL,
        payload     TEXT NOT NULL,
        revision    INTEGER NOT NULL,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        last_test   TEXT
    );
    CREATE TABLE IF NOT EXISTS bot_templates (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        kind        TEXT NOT NULL,
        body        TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
    );
    -- direction: 'out' now; inbound @commands will add 'in' rows to the same list.
    CREATE TABLE IF NOT EXISTS bot_history (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        bot_id      TEXT NOT NULL,
        at          INTEGER NOT NULL,
        direction   TEXT NOT NULL,
        destination TEXT NOT NULL,
        summary     TEXT NOT NULL,
        status      TEXT NOT NULL,
        error       TEXT,
        message_id  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_bot_history_bot ON bot_history(bot_id, id DESC);
    -- 命令: what people may @ an app bot to do (chat::Command as JSON).
    CREATE TABLE IF NOT EXISTS bot_commands (
        id          TEXT PRIMARY KEY,
        bot_id      TEXT NOT NULL,
        payload     TEXT NOT NULL,
        revision    INTEGER NOT NULL,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bot_commands_bot ON bot_commands(bot_id, created_at);
    -- Every @message handled once, across Lark's redeliveries and Penguin's restarts.
    CREATE TABLE IF NOT EXISTS bot_inbound (
        bot_id      TEXT NOT NULL,
        message_id  TEXT NOT NULL,
        at          INTEGER NOT NULL,
        PRIMARY KEY (bot_id, message_id)
    );
    -- A write command waiting for its 确认: one use, 5 minutes.
    CREATE TABLE IF NOT EXISTS bot_confirms (
        id              TEXT PRIMARY KEY,
        bot_id          TEXT NOT NULL,
        command_id      TEXT NOT NULL,
        command_rev     INTEGER NOT NULL,
        chat_id         TEXT NOT NULL,
        requester       TEXT NOT NULL,
        args            TEXT NOT NULL,
        history_id      INTEGER NOT NULL,
        card_message_id TEXT,
        created_at      INTEGER NOT NULL,
        expires_at      INTEGER NOT NULL,
        state           TEXT NOT NULL,
        confirmer       TEXT
    );
"#;

/// Columns added to `bot_history` after it first shipped: for inbound commands who asked and each step
/// (`[{step, at, who?, note?}]`); for a sent message its card title, body and colour (older lines keep only `summary`);
/// who caused each line (`source`, `source_detail`).
const HISTORY_COLUMNS: [(&str, &str); 7] =
    [("actor", "TEXT"), ("steps", "TEXT"), ("title", "TEXT"), ("body", "TEXT"), ("color", "TEXT"), ("source", "TEXT"), ("source_detail", "TEXT")];

/// How long an inbound message id is remembered (Lark redelivers within hours, not days).
const KEEP_INBOUND_MS: i64 = 7 * 24 * 3_600_000;
pub const MAX_COMMANDS: i64 = 50;

/// Creates the tables (idempotent); `db::apply_schema` runs it on every open.
pub fn apply_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(SCHEMA).map_err(|e| e.to_string())?;
    for (column, kind) in HISTORY_COLUMNS {
        let has: bool = conn
            .query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('bot_history') WHERE name = ?1)", [column], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if !has {
            // One transaction: a column added without its backfill would never be backfilled (it exists next time).
            let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
            tx.execute_batch(&format!("ALTER TABLE bot_history ADD COLUMN {column} {kind}")).map_err(|e| e.to_string())?;
            if column == "source" {
                // Older @command and gap lines are known by their direction; an older sent line stays 来源未知 (NULL).
                tx.execute_batch("UPDATE bot_history SET source = 'command' WHERE direction = 'in'; UPDATE bot_history SET source = 'listen' WHERE direction = 'gap';")
                    .map_err(|e| e.to_string())?;
            }
            tx.commit().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn db(e: rusqlite::Error) -> BridgeError {
    BridgeError::internal(format!("bots database: {e}"))
}

pub(crate) fn now_ms() -> i64 {
    crate::ai_bridge::store::now_ms()
}

pub fn not_found() -> BridgeError {
    BridgeError::new("NOT_FOUND", "没有这个机器人（可能刚被删除）", "No such bot (it may have just been deleted)", false)
}

pub fn conflict() -> BridgeError {
    BridgeError::new(
        "CONFLICT",
        "这个机器人刚被改过（别的窗口或导入设置），请重新打开再改",
        "This bot was just changed elsewhere (another window or a settings import); reopen it and try again",
        false,
    )
}

type Row = (String, String, String, String, i64, i64, i64, Option<String>);

fn read_row(r: &rusqlite::Row) -> rusqlite::Result<Row> {
    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?))
}

fn detail((id, name, _kind, payload, revision, created_at, updated_at, last_test): Row) -> Result<BotDetail, BridgeError> {
    let config: Config = serde_json::from_str(&payload).map_err(|e| BridgeError::internal(format!("bot {id}: stored settings unreadable: {e}")))?;
    let last_test = last_test.and_then(|t| serde_json::from_str::<LastTest>(&t).ok());
    Ok(BotDetail { id, name, config, revision, created_at, updated_at, last_test })
}

const COLUMNS: &str = "id, name, kind, payload, revision, created_at, updated_at, last_test";

pub fn get(conn: &Connection, id: &str) -> Result<Option<BotDetail>, BridgeError> {
    let row = conn.query_row(&format!("SELECT {COLUMNS} FROM bots WHERE id = ?1"), [id], read_row).optional().map_err(db)?;
    row.map(detail).transpose()
}

pub fn require(conn: &Connection, id: &str) -> Result<BotDetail, BridgeError> {
    get(conn, id)?.ok_or_else(not_found)
}

pub fn all(conn: &Connection) -> Result<Vec<BotDetail>, BridgeError> {
    let mut stmt = conn.prepare(&format!("SELECT {COLUMNS} FROM bots ORDER BY created_at, rowid")).map_err(db)?;
    let rows = stmt.query_map([], read_row).map_err(db)?.collect::<Result<Vec<_>, _>>().map_err(db)?;
    rows.into_iter().map(detail).collect()
}

/// Every bot with today's sends (since the MYT midnight) and its newest sent message.
pub fn list(conn: &Connection) -> Result<Vec<BotSummary>, BridgeError> {
    let since = super::myt_midnight(now_ms());
    let mut tallies: HashMap<String, Tally> = HashMap::new();
    let mut stmt = conn
        .prepare("SELECT bot_id, COUNT(*), SUM(status = 'failed'), SUM(status = 'unknown') FROM bot_history WHERE direction = 'out' AND at >= ?1 GROUP BY bot_id")
        .map_err(db)?;
    for row in stmt.query_map([since], |r| Ok((r.get::<_, String>(0)?, Tally { sent: r.get(1)?, failed: r.get(2)?, unknown: r.get(3)? }))).map_err(db)? {
        let (id, tally) = row.map_err(db)?;
        tallies.insert(id, tally);
    }
    // SQLite gives the bare columns of the row MAX(id) picked: each bot's newest sent line.
    let mut lasts: HashMap<String, LastSent> = HashMap::new();
    let mut stmt = conn.prepare("SELECT bot_id, MAX(id), at, summary, title, status FROM bot_history WHERE direction = 'out' GROUP BY bot_id").map_err(db)?;
    for row in stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, LastSent { at: r.get(2)?, summary: r.get(3)?, title: r.get(4)?, status: r.get(5)? }))).map_err(db)? {
        let (id, last) = row.map_err(db)?;
        lasts.insert(id, last);
    }
    Ok(all(conn)?
        .iter()
        .map(|bot| BotSummary { today: tallies.get(&bot.id).copied().unwrap_or_default(), last_sent: lasts.remove(&bot.id), ..bot.summary() })
        .collect())
}

pub fn insert(conn: &Connection, id: &str, name: &str, config: &Config, revision: i64, at: i64) -> Result<(), BridgeError> {
    let payload = serde_json::to_string(config).map_err(|e| BridgeError::internal(e.to_string()))?;
    conn.execute(
        "INSERT INTO bots (id, name, kind, payload, revision, created_at, updated_at, last_test) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, NULL)",
        params![id, name, config.kind(), payload, revision, at],
    )
    .map_err(db)?;
    Ok(())
}

pub fn count(conn: &Connection, table: &str) -> Result<i64, BridgeError> {
    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0)).map_err(db)
}

/// Writes `config` over the bot at `revision`; the last test goes (it was about the old settings).
pub fn update(conn: &Connection, id: &str, revision: i64, name: &str, config: &Config) -> Result<(), BridgeError> {
    let payload = serde_json::to_string(config).map_err(|e| BridgeError::internal(e.to_string()))?;
    let changed = conn
        .execute(
            "UPDATE bots SET name = ?3, kind = ?4, payload = ?5, revision = revision + 1, updated_at = ?6, last_test = NULL WHERE id = ?1 AND revision = ?2",
            params![id, revision, name, config.kind(), payload, now_ms()],
        )
        .map_err(db)?;
    if changed == 0 {
        return Err(if get(conn, id)?.is_some() { conflict() } else { not_found() });
    }
    Ok(())
}

/// Deletes the bot at `revision` and its history (a deleted bot's lines would name nothing).
pub fn delete(conn: &mut Connection, id: &str, revision: i64) -> Result<(), BridgeError> {
    let tx = conn.transaction().map_err(db)?;
    let changed = tx.execute("DELETE FROM bots WHERE id = ?1 AND revision = ?2", params![id, revision]).map_err(db)?;
    if changed == 0 {
        return Err(if get(&tx, id)?.is_some() { conflict() } else { not_found() });
    }
    for table in ["bot_history", "bot_commands", "bot_confirms", "bot_inbound"] {
        tx.execute(&format!("DELETE FROM {table} WHERE bot_id = ?1"), [id]).map_err(db)?;
    }
    tx.commit().map_err(db)
}

pub fn set_last_test(conn: &Connection, id: &str, revision: i64, test: &LastTest) -> Result<(), BridgeError> {
    let text = serde_json::to_string(test).map_err(|e| BridgeError::internal(e.to_string()))?;
    // Only for the settings it was made with.
    conn.execute("UPDATE bots SET last_test = ?3 WHERE id = ?1 AND revision = ?2", params![id, revision, text]).map_err(db)?;
    Ok(())
}

// --- history ---------------------------------------------------------------------------------

pub fn record(conn: &Connection, entry: &HistoryEntry, keep: i64) -> Result<i64, BridgeError> {
    let error = entry.error.as_ref().map(|e| serde_json::to_string(e).unwrap_or_default());
    let steps = (!entry.steps.is_empty()).then(|| serde_json::to_string(&entry.steps).unwrap_or_default());
    conn.execute(
        "INSERT INTO bot_history (bot_id, at, direction, destination, summary, status, error, message_id, actor, steps, title, body, color, source, source_detail) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
        params![entry.bot_id, entry.at, entry.direction, entry.destination, entry.summary, entry.status, error, entry.message_id, entry.actor, steps, entry.title, entry.body, entry.color, entry.source, entry.source_detail],
    )
    .map_err(db)?;
    let id = conn.last_insert_rowid();
    conn.execute("DELETE FROM bot_history WHERE id <= ?1 - ?2", params![id, keep]).map_err(db)?;
    Ok(id)
}

/// Only the lines that match every filter given; none: every line. Over all kept lines (paged by `before`).
#[derive(Default, Debug)]
pub struct HistoryFilter {
    /// `out`, `in` or `gap`.
    pub direction: Option<String>,
    pub status: Option<String>,
    /// 有问题: failed, or a result nobody knows.
    pub problem: bool,
    /// Exactly this destination (`webhook`, `chat:<id>`, `user:<id>`).
    pub destination: Option<String>,
    /// `at` from (inclusive) / to (exclusive), ms.
    pub since: Option<i64>,
    pub until: Option<i64>,
    /// A `HistoryEntry::source`, or `unknown` for lines saved before it was kept.
    pub source: Option<String>,
    /// Words in the summary, card title or body, who asked, or the source's detail (ASCII case ignored).
    pub query: Option<String>,
}

/// Newest first; `before`: the id of the oldest line already shown.
pub fn history(conn: &Connection, bot_id: Option<&str>, limit: u32, before: Option<i64>, filter: &HistoryFilter) -> Result<Vec<HistoryEntry>, BridgeError> {
    // instr, not LIKE: the owner's % and _ are words. SQLite's lower() folds ASCII only, so the words are folded the same.
    let query = filter.query.as_deref().map(str::to_ascii_lowercase);
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {HISTORY_SELECT} FROM bot_history WHERE (?1 IS NULL OR bot_id = ?1) AND (?2 IS NULL OR id < ?2) AND (?4 IS NULL OR direction = ?4) AND (?5 IS NULL OR status = ?5)
             AND (?6 = 0 OR status IN ('failed', 'unknown')) AND (?7 IS NULL OR destination = ?7) AND (?8 IS NULL OR at >= ?8) AND (?9 IS NULL OR at < ?9)
             AND (?10 IS NULL OR source = ?10 OR (?10 = 'unknown' AND source IS NULL))
             AND (?11 IS NULL OR instr(lower(summary || char(10) || COALESCE(title, '') || char(10) || COALESCE(body, '') || char(10) || COALESCE(actor, '') || char(10) || COALESCE(source_detail, '')), ?11) > 0)
             ORDER BY id DESC LIMIT ?3"
        ))
        .map_err(db)?;
    let rows = stmt
        .query_map(params![bot_id, before, limit, filter.direction, filter.status, filter.problem, filter.destination, filter.since, filter.until, filter.source, query], history_row)
        .map_err(db)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(db)
}

const HISTORY_SELECT: &str = "id, bot_id, at, direction, destination, summary, status, error, message_id, actor, steps, title, body, color, source, source_detail";

fn history_row(r: &rusqlite::Row) -> rusqlite::Result<HistoryEntry> {
    Ok(HistoryEntry {
        id: r.get(0)?,
        bot_id: r.get(1)?,
        at: r.get(2)?,
        direction: r.get(3)?,
        destination: r.get(4)?,
        summary: r.get(5)?,
        status: r.get(6)?,
        error: r.get::<_, Option<String>>(7)?.and_then(|t| serde_json::from_str(&t).ok()),
        message_id: r.get(8)?,
        actor: r.get(9)?,
        steps: r.get::<_, Option<String>>(10)?.and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default(),
        title: r.get(11)?,
        body: r.get(12)?,
        color: r.get(13)?,
        source: r.get(14)?,
        source_detail: r.get(15)?,
    })
}

pub fn history_entry(conn: &Connection, id: i64) -> Result<Option<HistoryEntry>, BridgeError> {
    conn.query_row(&format!("SELECT {HISTORY_SELECT} FROM bot_history WHERE id = ?1"), [id], history_row).optional().map_err(db)
}

/// A line's status, error and one more step (an inbound command moving on).
pub fn history_step(conn: &Connection, id: i64, status: &str, step: Step, error: Option<&BridgeError>) -> Result<(), BridgeError> {
    let Some(mut entry) = history_entry(conn, id)? else { return Ok(()) };
    entry.steps.push(step);
    let error = error.map(|e| serde_json::to_string(e).unwrap_or_default());
    conn.execute(
        "UPDATE bot_history SET status = ?2, steps = ?3, error = COALESCE(?4, error) WHERE id = ?1",
        params![id, status, serde_json::to_string(&entry.steps).unwrap_or_default(), error],
    )
    .map_err(db)?;
    Ok(())
}

/// The bot's open gap (a `gap` line not yet closed), if any.
pub fn open_gap(conn: &Connection, bot_id: &str) -> Result<Option<i64>, BridgeError> {
    conn.query_row("SELECT id FROM bot_history WHERE bot_id = ?1 AND direction = 'gap' AND status = 'open' ORDER BY id DESC LIMIT 1", [bot_id], |r| r.get(0)).optional().map_err(db)
}

/// The bot's gaps (newest first) that ended after `since` or are still open.
pub fn gaps(conn: &Connection, bot_id: &str, since: i64) -> Result<Vec<HistoryEntry>, BridgeError> {
    let mut stmt = conn
        .prepare(&format!("SELECT {HISTORY_SELECT} FROM bot_history WHERE bot_id = ?1 AND direction = 'gap' ORDER BY id DESC LIMIT 20"))
        .map_err(db)?;
    let rows = stmt.query_map([bot_id], history_row).map_err(db)?.collect::<Result<Vec<_>, _>>().map_err(db)?;
    Ok(rows.into_iter().filter(|g| g.status == "open" || g.steps.last().is_some_and(|s| s.at >= since)).collect())
}

// --- commands --------------------------------------------------------------------------------

fn command_row(r: &rusqlite::Row) -> rusqlite::Result<(String, String, String, i64, i64, i64)> {
    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))
}

fn command_detail((id, bot_id, payload, revision, created_at, updated_at): (String, String, String, i64, i64, i64)) -> Result<CommandDetail, BridgeError> {
    let command: Command = serde_json::from_str(&payload).map_err(|e| BridgeError::internal(format!("command {id}: stored settings unreadable: {e}")))?;
    Ok(CommandDetail { writes: command.op.writes(), id, bot_id, command, revision, created_at, updated_at })
}

/// A bot's commands (all bots' with `None`), oldest first.
pub fn commands(conn: &Connection, bot_id: Option<&str>) -> Result<Vec<CommandDetail>, BridgeError> {
    let mut stmt = conn
        .prepare("SELECT id, bot_id, payload, revision, created_at, updated_at FROM bot_commands WHERE ?1 IS NULL OR bot_id = ?1 ORDER BY created_at, rowid")
        .map_err(db)?;
    let rows = stmt.query_map([bot_id], command_row).map_err(db)?.collect::<Result<Vec<_>, _>>().map_err(db)?;
    rows.into_iter().map(command_detail).collect()
}

pub fn command(conn: &Connection, id: &str) -> Result<Option<CommandDetail>, BridgeError> {
    let row = conn.query_row("SELECT id, bot_id, payload, revision, created_at, updated_at FROM bot_commands WHERE id = ?1", [id], command_row).optional().map_err(db)?;
    row.map(command_detail).transpose()
}

pub fn insert_command(conn: &Connection, id: &str, bot_id: &str, command: &Command, revision: i64, at: i64) -> Result<(), BridgeError> {
    let payload = serde_json::to_string(command).map_err(|e| BridgeError::internal(e.to_string()))?;
    conn.execute(
        "INSERT INTO bot_commands (id, bot_id, payload, revision, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
        params![id, bot_id, payload, revision, at],
    )
    .map_err(db)?;
    Ok(())
}

/// Writes `command` over the one at `revision` (false: it changed or went meanwhile).
pub fn update_command(conn: &Connection, id: &str, revision: i64, command: &Command) -> Result<bool, BridgeError> {
    let payload = serde_json::to_string(command).map_err(|e| BridgeError::internal(e.to_string()))?;
    let changed = conn
        .execute("UPDATE bot_commands SET payload = ?3, revision = revision + 1, updated_at = ?4 WHERE id = ?1 AND revision = ?2", params![id, revision, payload, now_ms()])
        .map_err(db)?;
    Ok(changed > 0)
}

pub fn delete_command(conn: &Connection, id: &str, revision: i64) -> Result<bool, BridgeError> {
    Ok(conn.execute("DELETE FROM bot_commands WHERE id = ?1 AND revision = ?2", params![id, revision]).map_err(db)? > 0)
}

/// Sets an app bot's `listen` (its revision moves on: a page open on it reloads). False: it changed meanwhile.
pub fn set_listen(conn: &Connection, id: &str, revision: i64, config: &Config) -> Result<bool, BridgeError> {
    let payload = serde_json::to_string(config).map_err(|e| BridgeError::internal(e.to_string()))?;
    let changed = conn
        .execute("UPDATE bots SET payload = ?3, revision = revision + 1, updated_at = ?4 WHERE id = ?1 AND revision = ?2", params![id, revision, payload, now_ms()])
        .map_err(db)?;
    Ok(changed > 0)
}

// --- inbound ---------------------------------------------------------------------------------

/// True the first time `message_id` is seen for this bot (it is remembered); false for a redelivery.
pub fn first_seen(conn: &Connection, bot_id: &str, message_id: &str) -> Result<bool, BridgeError> {
    let now = now_ms();
    conn.execute("DELETE FROM bot_inbound WHERE at < ?1", [now - KEEP_INBOUND_MS]).map_err(db)?;
    Ok(conn.execute("INSERT OR IGNORE INTO bot_inbound (bot_id, message_id, at) VALUES (?1, ?2, ?3)", params![bot_id, message_id, now]).map_err(db)? > 0)
}

pub fn insert_confirm(conn: &Connection, c: &Confirm) -> Result<(), BridgeError> {
    conn.execute(
        "INSERT INTO bot_confirms (id, bot_id, command_id, command_rev, chat_id, requester, args, history_id, card_message_id, created_at, expires_at, state, confirmer)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![c.id, c.bot_id, c.command_id, c.command_rev, c.chat_id, c.requester, c.args.to_string(), c.history_id, c.card_message_id, c.created_at, c.expires_at, c.state, c.confirmer],
    )
    .map_err(db)?;
    Ok(())
}

pub fn confirm(conn: &Connection, id: &str) -> Result<Option<Confirm>, BridgeError> {
    conn.query_row(
        "SELECT id, bot_id, command_id, command_rev, chat_id, requester, args, history_id, card_message_id, created_at, expires_at, state, confirmer FROM bot_confirms WHERE id = ?1",
        [id],
        |r| {
            Ok(Confirm {
                id: r.get(0)?,
                bot_id: r.get(1)?,
                command_id: r.get(2)?,
                command_rev: r.get(3)?,
                chat_id: r.get(4)?,
                requester: r.get(5)?,
                args: serde_json::from_str(&r.get::<_, String>(6)?).unwrap_or(Value::Null),
                history_id: r.get(7)?,
                card_message_id: r.get(8)?,
                created_at: r.get(9)?,
                expires_at: r.get(10)?,
                state: r.get(11)?,
                confirmer: r.get(12)?,
            })
        },
    )
    .optional()
    .map_err(db)
}

/// Moves a confirmation from `from` to `to` (false: it was not in `from` any more: one use).
pub fn move_confirm(conn: &Connection, id: &str, from: &str, to: &str, confirmer: Option<&str>) -> Result<bool, BridgeError> {
    Ok(conn
        .execute("UPDATE bot_confirms SET state = ?3, confirmer = COALESCE(?4, confirmer) WHERE id = ?1 AND state = ?2", params![id, from, to, confirmer])
        .map_err(db)?
        > 0)
}

pub fn set_confirm_card(conn: &Connection, id: &str, message_id: &str) -> Result<(), BridgeError> {
    conn.execute("UPDATE bot_confirms SET card_message_id = ?2 WHERE id = ?1", params![id, message_id]).map_err(db)?;
    Ok(())
}

/// Pending confirmations past their time (each is marked expired by its caller).
pub fn expired_confirms(conn: &Connection, now: i64) -> Result<Vec<String>, BridgeError> {
    let mut stmt = conn.prepare("SELECT id FROM bot_confirms WHERE state = 'pending' AND expires_at <= ?1").map_err(db)?;
    let ids = stmt.query_map([now], |r| r.get(0)).map_err(db)?.collect::<Result<Vec<String>, _>>().map_err(db)?;
    Ok(ids)
}

// --- templates -------------------------------------------------------------------------------

pub fn templates(conn: &Connection) -> Result<Vec<Template>, BridgeError> {
    let mut stmt = conn.prepare("SELECT id, name, kind, body, created_at, updated_at FROM bot_templates ORDER BY created_at, rowid").map_err(db)?;
    let rows = stmt
        .query_map([], |r| {
            let body: String = r.get(3)?;
            Ok(Template { id: r.get(0)?, name: r.get(1)?, kind: r.get(2)?, body: serde_json::from_str(&body).unwrap_or(Value::Null), created_at: r.get(4)?, updated_at: r.get(5)? })
        })
        .map_err(db)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(db)
}

pub fn put_template(conn: &Connection, t: &Template) -> Result<(), BridgeError> {
    conn.execute(
        "INSERT INTO bot_templates (id, name, kind, body, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, kind = excluded.kind, body = excluded.body, updated_at = excluded.updated_at",
        params![t.id, t.name, t.kind, t.body.to_string(), t.created_at, t.updated_at],
    )
    .map_err(db)?;
    Ok(())
}

pub fn delete_template(conn: &Connection, id: &str) -> Result<bool, BridgeError> {
    Ok(conn.execute("DELETE FROM bot_templates WHERE id = ?1", [id]).map_err(db)? > 0)
}
