//! The calls an AI made through Penguin (Client calls and REST sends), kept so the owner can open one in a new tab
//! (`penguin://open/client?call=<id>`) with its request, its answer and 请求详情, without sending it again.
//! What is kept is what the app sent and got, headers as sent included: this is the owner's own database, and the
//! owner's rule is that the UI shows credentials in full. None of it goes back to the AI: a tool answers only the
//! id (as a link), and the one reader is the app's own command `ai_call_get`.
//! The last 200 calls of the last 7 days are kept; older ones go on every insert.
use std::time::Duration;

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};

use super::{authorize, store, BridgeError, ConfirmSummary, FnTool};

const KEEP: i64 = 200;
const KEEP_MS: i64 = 7 * 86_400_000;
/// A call's record past this is cut (`envelope::cap`): a huge answer still opens, shortened.
const MAX_RECORD: usize = 4 * 1024 * 1024;
/// call_method adds what it decoded within this time of the call.
const VIEW_WINDOW_MS: i64 = 15 * 60_000;

pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS ai_calls (
    id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('client','rest')),
    client TEXT NOT NULL DEFAULT '',
    record TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_calls_at ON ai_calls (at DESC);
";

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AiCall {
    pub id: String,
    pub at: i64,
    pub kind: String,
    /// The MCP client that made it.
    pub client: String,
    pub record: Value,
}

fn bounded(mut record: Value) -> Value {
    if let Some(cut) = super::envelope::cap(&mut record, MAX_RECORD) {
        record["cut"] = json!(cut.omitted);
    }
    record
}

#[cfg(test)]
pub(crate) fn insert(conn: &Connection, kind: &str, client: &str, record: Value) -> Result<String, String> {
    let id = uuid::Uuid::new_v4().to_string();
    insert_as(conn, &id, kind, client, record)?;
    Ok(id)
}

fn insert_as(conn: &Connection, id: &str, kind: &str, client: &str, record: Value) -> Result<(), String> {
    let now = store::now_ms();
    let text = bounded(record).to_string();
    conn.execute("INSERT INTO ai_calls (id, at, kind, client, record) VALUES (?1, ?2, ?3, ?4, ?5)", params![id, now, kind, client, text]).map_err(|e| e.to_string())?;
    conn.execute(
        "DELETE FROM ai_calls WHERE at < ?1 OR id NOT IN (SELECT id FROM ai_calls ORDER BY at DESC, rowid DESC LIMIT ?2)",
        params![now - KEEP_MS, KEEP],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

type Job = Box<dyn FnOnce() + Send>;

/// The one thread that writes call records, in the order they were made: a call's answer never waits for its record,
/// and a later read or `add_view` (queued behind it) always finds it.
fn writer() -> &'static std::sync::mpsc::Sender<Job> {
    static WRITER: std::sync::OnceLock<std::sync::mpsc::Sender<Job>> = std::sync::OnceLock::new();
    WRITER.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<Job>();
        std::thread::Builder::new().name("ai-calls".into()).spawn(move || rx.into_iter().for_each(|job| drop(std::panic::catch_unwind(std::panic::AssertUnwindSafe(job))))).expect("spawn the call record writer");
        tx
    })
}

/// `job` run after every record queued before it; its answer.
fn in_order<T: Send + 'static>(job: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    writer().send(Box::new(move || drop(tx.send(job())))).map_err(|_| "the call record writer stopped".to_string())?;
    rx.recv().map_err(|_| "the call record writer stopped".to_string())
}

pub(crate) fn get(conn: &Connection, id: &str) -> Result<Option<AiCall>, String> {
    let row = conn
        .query_row("SELECT id, at, kind, client, record FROM ai_calls WHERE id = ?1 AND at >= ?2", params![id, store::now_ms() - KEEP_MS], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?))
        })
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(row.map(|(id, at, kind, client, record)| AiCall { id, at, kind, client, record: serde_json::from_str(&record).unwrap_or(Value::Null) }))
}

/// Adds what call_method decoded (`view`) to a Client call of the last minutes that has none yet. What the app sent
/// and got stays as it was.
pub(crate) fn add_view(conn: &Connection, id: &str, view: Value) -> Result<bool, String> {
    let Some(call) = get(conn, id)? else { return Ok(false) };
    if call.kind != "client" || call.at < store::now_ms() - VIEW_WINDOW_MS || call.record.get("view").is_some() {
        return Ok(false);
    }
    let mut record = call.record;
    record["view"] = view;
    conn.execute("UPDATE ai_calls SET record = ?2 WHERE id = ?1", params![id, bounded(record).to_string()]).map_err(|e| e.to_string())?;
    Ok(true)
}

/// Records a call made by the running AI call and marks its answer's link. The record is written off the call's path
/// (`writer`). Best effort: a call that went out is never failed because it could not be recorded (its link then
/// opens as no longer kept).
pub(crate) fn record(kind: &'static str, record: Value) -> Option<String> {
    let client = super::CALL.try_with(|c| c.client.clone()).unwrap_or_default();
    let id = uuid::Uuid::new_v4().to_string();
    let link = super::open_link::build(kind, &[("call".into(), id.clone())]).ok()?;
    let row = id.clone();
    let job: Job = Box::new(move || {
        if let Err(error) = store::open().and_then(|conn| insert_as(&conn, &row, kind, &client, record)) {
            eprintln!("ai bridge: recording the call failed: {}", super::redact::scrub_text(&error));
        }
    });
    writer().send(job).ok()?;
    super::mark_open(&link);
    Some(id)
}

/// call_method's view handed in with the call itself (`client_call`'s `view`): kept with the record when the owner
/// allows `app.open_view` without asking, as `client_call_record` would have (that one asks on Ask; this never asks).
pub(crate) fn view_of(args: &Value) -> Option<Value> {
    let mut view = args.get("view").filter(|v| v.is_object())?.clone();
    let allowed = store::open().and_then(|conn| super::permissions::resolve(&conn, &super::open_link::OPEN_VIEW, None, None));
    if !matches!(allowed, Ok(super::Perm::Allow)) {
        return None;
    }
    view["recordedBy"] = json!("call_method");
    Some(view)
}

/// The decoded request and answer of a Client call, as call_method gives it.
pub(crate) fn view_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "description": "What call_method decoded",
        "properties": {
            "packageName": { "type": "string", "maxLength": 256, "description": "Installed package of the method" },
            "serviceName": { "type": "string", "maxLength": 256, "description": "Service of the method" },
            "methodName": { "type": "string", "maxLength": 256, "description": "Method name" },
            "servicePath": { "type": "string", "maxLength": 512, "description": "Full service path, /pkg.Service/Method" },
            "environmentName": { "type": "string", "maxLength": 128, "description": "Environment the call used" },
            "site": { "type": "string", "maxLength": 64, "description": "Site of the environment" },
            "body": { "type": "string", "maxLength": 1_048_576, "description": "The request body as JSON text" },
            "response": { "type": ["object", "array", "string", "number", "boolean", "null"], "description": "The decoded answer as call_method returned it" }
        }
    })
}

/// The Client / REST page: one call to open in a new tab. App UI only; no bridge tool reads a record.
#[tauri::command]
pub(crate) fn ai_call_get(id: String) -> Result<Option<AiCall>, String> {
    if super::CALL.try_with(|_| ()).is_ok() {
        return Err("a recorded call is shown in Penguin only".into());
    }
    in_order(move || store::open().and_then(|conn| get(&conn, &id)))?
}

async fn record_view(args: Value) -> Result<Value, BridgeError> {
    let id = args.get("call").and_then(Value::as_str).unwrap_or_default().to_owned();
    let summary = ConfirmSummary {
        title: "记下 AI 的调用，以便在 Penguin 打开".into(),
        target: "Penguin › Client".into(),
        operation: "add the decoded request and answer to a call the AI just made (nothing is sent)".into(),
        ..Default::default()
    };
    authorize(&super::open_link::OPEN_VIEW, None, None, summary).await?;
    let mut view = args.get("view").cloned().unwrap_or(Value::Null);
    if !view.is_object() {
        return Err(BridgeError::invalid("view must be an object"));
    }
    view["recordedBy"] = json!("call_method");
    let added = in_order(move || store::open().and_then(|conn| add_view(&conn, &id, view))).and_then(|r| r).map_err(BridgeError::failed)?;
    Ok(json!({ "recorded": added }))
}

pub(crate) fn register() {
    super::register_tool(
        "client_call_record",
        super::open_link::OPEN_VIEW,
        FnTool {
            description: "Used by call_method: adds the decoded request and answer to the Client call it just made through the app, so the owner can open it in Penguin (penguin://open/client?call=...). Sends nothing.",
            schema: || {
                json!({
                    "type": "object",
                    "required": ["call", "view"],
                    "additionalProperties": false,
                    "properties": {
                        "call": { "type": "string", "pattern": "^[A-Za-z0-9-]{1,64}$", "description": "The call id from the client_call answer's openInPenguin link" },
                        "view": view_schema()
                    }
                })
            },
            ui_command: "ai_call_get",
            example: || json!({ "call": "00000000-0000-0000-0000-000000000000", "view": { "methodName": "Get", "body": "{}" } }),
            mcp_name: Some("call_method"),
            timeout: Duration::from_secs(10),
            run: |args| Box::pin(record_view(args)),
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA).unwrap();
        conn
    }

    #[test]
    fn keeps_the_last_200_of_7_days() {
        let conn = db();
        let first = insert(&conn, "rest", "c", json!({ "n": 0 })).unwrap();
        conn.execute("UPDATE ai_calls SET at = at - ?1 WHERE id = ?2", params![KEEP_MS + 1, first]).unwrap();
        assert!(get(&conn, &first).unwrap().is_none(), "past 7 days it is not shown");
        let mut ids = Vec::new();
        for n in 0..(KEEP + 5) {
            ids.push(insert(&conn, "client", "c", json!({ "n": n })).unwrap());
        }
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM ai_calls", [], |r| r.get(0)).unwrap();
        assert_eq!(count, KEEP);
        assert!(get(&conn, &ids[0]).unwrap().is_none());
        let last = get(&conn, ids.last().unwrap()).unwrap().unwrap();
        assert_eq!((last.kind.as_str(), last.record["n"].as_i64()), ("client", Some(KEEP + 4)));
    }

    #[test]
    fn a_view_is_added_once_to_a_recent_client_call() {
        let conn = db();
        let id = insert(&conn, "client", "c", json!({ "protocol": "grpc-web", "request": { "headers": { "authorization": "Bearer x" } } })).unwrap();
        assert!(add_view(&conn, &id, json!({ "body": "{}" })).unwrap());
        assert!(!add_view(&conn, &id, json!({ "body": "{\"again\":1}" })).unwrap(), "only once");
        let call = get(&conn, &id).unwrap().unwrap();
        assert_eq!(call.record["view"]["body"], "{}");
        assert_eq!(call.record["request"]["headers"]["authorization"], "Bearer x", "what was sent stays");
        let rest = insert(&conn, "rest", "c", json!({})).unwrap();
        assert!(!add_view(&conn, &rest, json!({})).unwrap(), "REST calls take no view");
        assert!(!add_view(&conn, "missing", json!({})).unwrap());
    }

    #[test]
    fn a_huge_answer_is_cut_not_refused() {
        let conn = db();
        let id = insert(&conn, "client", "c", json!({ "output": { "stdout": "x".repeat(MAX_RECORD + 10) } })).unwrap();
        let call = get(&conn, &id).unwrap().unwrap();
        assert!(call.record.to_string().len() <= MAX_RECORD + 512);
        assert!(call.record["cut"].is_array());
    }
}
