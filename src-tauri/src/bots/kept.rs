//! 再用这张: every card sent is kept as blocks beside its history line (its `{{variables}}`, the values they had and
//! the template it came from), so the owner (and the AI) can open a sent card in the builder again. A line from before
//! cards were kept is rebuilt from its title and body (`exact: false`). Rows go with their history line.
use std::collections::BTreeMap;

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::Value;

use super::blocks::{self, CardDoc};
use super::Message;
use crate::ai_bridge::BridgeError;

const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS bot_sent_cards (
    history_id  INTEGER PRIMARY KEY,
    doc         TEXT NOT NULL,
    vals        TEXT NOT NULL,
    template_id TEXT
)";

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SentCard {
    pub doc: CardDoc,
    pub values: BTreeMap<String, String>,
    pub template_id: Option<String>,
    /// false: rebuilt from the line's title and body (its buttons and layout were not kept then).
    pub exact: bool,
}

fn db(e: rusqlite::Error) -> BridgeError {
    BridgeError::internal(e.to_string())
}

/// Keeps the card `message` that history line `history_id` sent (a text: nothing), and drops rows whose line is gone.
pub fn put(conn: &Connection, history_id: i64, message: &Message) -> Result<(), BridgeError> {
    let (doc, values, template_id) = match message {
        Message::Blocks { doc, values, template_id } => (doc.clone(), values.clone(), template_id.clone()),
        other => match blocks::from_message(other) {
            Some((doc, _)) => (doc, BTreeMap::new(), None),
            None => return Ok(()),
        },
    };
    conn.execute(SCHEMA, []).map_err(db)?;
    let (doc, values) = (serde_json::to_string(&doc).unwrap_or_default(), serde_json::to_string(&values).unwrap_or_default());
    conn.execute("INSERT OR REPLACE INTO bot_sent_cards (history_id, doc, vals, template_id) VALUES (?1, ?2, ?3, ?4)", params![history_id, doc, values, template_id]).map_err(db)?;
    conn.execute("DELETE FROM bot_sent_cards WHERE history_id NOT IN (SELECT id FROM bot_history)", []).map_err(db)?;
    Ok(())
}

/// The card history line `history_id` sent, as blocks; none: no such sent line, or it was a text.
pub fn get(conn: &Connection, history_id: i64) -> Result<Option<SentCard>, BridgeError> {
    conn.execute(SCHEMA, []).map_err(db)?;
    let kept: Option<(String, String, Option<String>)> = conn
        .query_row("SELECT c.doc, c.vals, c.template_id FROM bot_sent_cards c JOIN bot_history h ON h.id = c.history_id WHERE c.history_id = ?1", [history_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()
        .map_err(db)?;
    if let Some((doc, values, template_id)) = kept {
        let doc = serde_json::from_str(&doc).map_err(|e| BridgeError::internal(e.to_string()))?;
        let values = serde_json::from_str(&values).unwrap_or_default();
        return Ok(Some(SentCard { doc, values, template_id, exact: true }));
    }
    let line: Option<(Option<String>, Option<String>, Option<String>)> = conn
        .query_row("SELECT title, body, color FROM bot_history WHERE id = ?1 AND direction = 'out'", [history_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()
        .map_err(db)?;
    let Some((Some(title), body, color)) = line else { return Ok(None) };
    let old = Message::Card { title, color: color.unwrap_or_else(|| "blue".into()), body: body.unwrap_or_default(), buttons: Vec::new() };
    Ok(blocks::from_message(&old).map(|(doc, _)| SentCard { doc, values: BTreeMap::new(), template_id: None, exact: false }))
}

/// For an AI, why a line gave no card: NOT_FOUND when there is no sent line `history_id`, else it was a text.
pub fn not_a_card(conn: &Connection, history_id: i64) -> Result<Value, BridgeError> {
    let sent: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM bot_history WHERE id = ?1 AND direction = 'out')", [history_id], |r| r.get(0)).map_err(db)?;
    if !sent {
        return Err(BridgeError::new("NOT_FOUND", format!("没有编号 {history_id} 的已发消息（bot_history 列出它们）"), format!("No sent message {history_id} (bot_history lists them)"), false));
    }
    Ok(serde_json::json!({ "card": false, "kind": "text", "zh": "这条是文字消息，不是卡片：没有可再用的卡片。", "en": "This line is a text message, not a card: there is no card to reuse." }))
}

/// The AI's and the page's answer for one line.
pub fn read(conn: &Connection, history_id: i64) -> Result<Value, BridgeError> {
    match get(conn, history_id)? {
        Some(card) => serde_json::to_value(card).map_err(|e| BridgeError::internal(e.to_string())),
        None => Ok(Value::Null),
    }
}
