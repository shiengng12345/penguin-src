//! `jenkins_trigger`'s idempotency key: the first trigger with a key is kept 10 minutes (key, job, a digest of its
//! parameters, the queue receipt) in the app's database, and the same key again in that time answers that receipt
//! instead of starting a second build. Same pattern as the Broker's send ledger: the key is claimed before anything
//! is sent, so two calls with one key never both build. A rerun (`from_build`) counts its build number too.
use std::future::Future;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::super::Places;
use crate::ai_bridge::BridgeError;

const WINDOW_MS: i64 = 10 * 60 * 1000;

fn db(e: rusqlite::Error) -> BridgeError {
    BridgeError::internal(format!("jenkins trigger ledger: {e}"))
}

fn ensure(conn: &Connection) -> Result<(), BridgeError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS jenkins_trigger_ledger (
            key        TEXT PRIMARY KEY,
            job        TEXT NOT NULL,
            params     TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            receipt    TEXT
        );",
    )
    .map_err(db)
}

fn digest(parameters: &Map<String, Value>, from_build: Option<u64>) -> String {
    // serde_json's Map is ordered by key: the same parameters give the same digest. Without a rerun's build number it
    // is the digest it always was (NUL never starts a real parameter name).
    let mut all = parameters.clone();
    if let Some(n) = from_build {
        all.insert("\u{0}from_build".into(), json!(n));
    }
    format!("{:x}", Sha256::digest(Value::Object(all).to_string()))
}

fn check_key(key: &str) -> Result<(), BridgeError> {
    if key.is_empty() || key.len() > 128 || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b)) {
        return Err(BridgeError::invalid("idempotency_key is 1-128 letters, digits, '.', '_', ':' or '-'"));
    }
    Ok(())
}

/// What `key` holds within the window: the receipt an earlier trigger left, BUSY (one still running), CONFLICT (another
/// job or parameters), or nothing.
fn held(conn: &Connection, key: &str, job: &str, params_digest: &str, now: i64) -> Result<Option<Value>, BridgeError> {
    let row: Option<(String, String, Option<String>)> = conn
        .query_row("SELECT job, params, receipt FROM jenkins_trigger_ledger WHERE key = ?1 AND created_at >= ?2", params![key, now - WINDOW_MS], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()
        .map_err(db)?;
    match row {
        Some((j, p, _)) if j != job || p != params_digest => {
            Err(BridgeError::new("CONFLICT", "这个幂等键已经用于另一个 Jenkins 构建（不同的 job 或参数）", "This idempotency key was used for another trigger (another job or parameters); nothing was triggered", false))
        }
        Some((_, _, None)) => Err(BridgeError::new("BUSY", "同一个幂等键的触发还在进行中", "A trigger with this idempotency key is still running; check jenkins_queue", true)),
        Some((_, _, Some(receipt))) => Ok(Some(serde_json::from_str(&receipt).unwrap_or(Value::Null))),
        None => Ok(None),
    }
}

/// Claims `key` for this trigger, or answers the receipt an earlier trigger with it left.
fn claim(conn: &mut Connection, key: &str, job: &str, params_digest: &str, now: i64) -> Result<Option<Value>, BridgeError> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(db)?;
    tx.execute("DELETE FROM jenkins_trigger_ledger WHERE created_at < ?1", [now - WINDOW_MS]).map_err(db)?;
    let answer = held(&tx, key, job, params_digest, now)?;
    if answer.is_none() {
        tx.execute("INSERT INTO jenkins_trigger_ledger (key, job, params, created_at) VALUES (?1, ?2, ?3, ?4)", params![key, job, params_digest, now]).map_err(db)?;
    }
    tx.commit().map_err(db)?;
    Ok(answer)
}

/// `key` looked at without claiming it: the receipt it left (`replayed: true`), BUSY or CONFLICT as a trigger would
/// answer, or nothing when it is free. A rerun asks first, so a retry never reads build #N again (nor refuses because
/// the job changed after the first one started).
pub fn peek(places: &dyn Places, key: &str, job: &str, parameters: &Map<String, Value>, from_build: Option<u64>) -> Result<Option<Value>, BridgeError> {
    check_key(key)?;
    let conn = places.db()?;
    ensure(&conn)?;
    Ok(held(&conn, key, job, &digest(parameters, from_build), crate::ai_bridge::store::now_ms())?.map(|mut receipt| {
        receipt["replayed"] = json!(true);
        receipt
    }))
}

/// `jenkins_trigger` with an idempotency key: `start` (which answers with the `queueId`) runs once per key. The
/// receipt kept is the queue id and the job; a rerun's is its whole answer (the AI's copy: no hidden or password value).
pub async fn trigger_once(places: &dyn Places, key: &str, job: &str, parameters: &Map<String, Value>, from_build: Option<u64>, start: impl Future<Output = Result<Value, BridgeError>>) -> Result<Value, BridgeError> {
    check_key(key)?;
    let mut conn = places.db()?;
    ensure(&conn)?;
    let params_digest = digest(parameters, from_build);
    if let Some(mut receipt) = claim(&mut conn, key, job, &params_digest, crate::ai_bridge::store::now_ms())? {
        receipt["replayed"] = json!(true);
        return Ok(receipt);
    }
    match start.await {
        Ok(mut out) => {
            let mut receipt = if from_build.is_some() { out.clone() } else { json!({ "queueId": out["queueId"], "job": job }) };
            receipt["idempotencyKey"] = json!(key);
            conn.execute("UPDATE jenkins_trigger_ledger SET receipt = ?2 WHERE key = ?1", params![key, receipt.to_string()]).map_err(db)?;
            out["job"] = json!(job);
            out["idempotencyKey"] = json!(key);
            out["replayed"] = json!(false);
            Ok(out)
        }
        Err(e) => {
            // shortcut: a failed trigger frees its key, though one that got no answer may still have queued a build;
            // the description tells the AI to check jenkins_queue / jenkins_builds before retrying.
            let _ = conn.execute("DELETE FROM jenkins_trigger_ledger WHERE key = ?1", [key]);
            Err(e)
        }
    }
}
