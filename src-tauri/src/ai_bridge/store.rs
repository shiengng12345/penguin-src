//! The bridge's tables (permissions, audit log, the AI's recorded calls: `ai_calls`) live in the app database (`penguin.sqlite3`).
//! They are created here, on first use, so the shared schema file stays untouched.
use rusqlite::Connection;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS ai_permissions (
    module TEXT NOT NULL,
    op TEXT NOT NULL,
    site TEXT NOT NULL DEFAULT '',
    env TEXT NOT NULL DEFAULT '',
    perm TEXT NOT NULL CHECK (perm IN ('deny','ask','allow')),
    updated_at INTEGER NOT NULL,
    -- integrity::sign over (module, op, site, env, perm): a row written outside Penguin refuses.
    mac TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (module, op, site, env)
);
CREATE TABLE IF NOT EXISTS ai_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    client TEXT NOT NULL,
    tool TEXT NOT NULL,
    capability TEXT NOT NULL,
    site TEXT,
    env TEXT,
    title TEXT NOT NULL,
    target TEXT NOT NULL,
    operation TEXT NOT NULL,
    payload_shape TEXT NOT NULL,
    ai_reason TEXT,
    decision TEXT NOT NULL,
    outcome TEXT,
    error_code TEXT,
    duration_ms INTEGER
);
CREATE INDEX IF NOT EXISTS ai_audit_log_at ON ai_audit_log (at DESC);
";

#[cfg(test)]
static TEST_DB_GLOBAL: std::sync::Mutex<Option<std::path::PathBuf>> = std::sync::Mutex::new(None);

/// Tests point the bridge at their own database file (never the product DB).
#[cfg(test)]
pub(crate) fn use_test_db(path: Option<std::path::PathBuf>) {
    *TEST_DB_GLOBAL.lock().unwrap_or_else(|e| e.into_inner()) = path;
}

pub(crate) fn open() -> Result<Connection, String> {
    #[cfg(test)]
    let conn = {
        let path = TEST_DB_GLOBAL.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let Some(path) = path else {
            return Err("no test database configured".into());
        };
        Connection::open(path).map_err(|e| e.to_string())?
    };
    #[cfg(not(test))]
    let conn = crate::db::open_product_db_shared()?;
    ensure(&conn)?;
    Ok(conn)
}

pub(crate) fn ensure(conn: &Connection) -> Result<(), String> {
    conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(|e| e.to_string())?;
    conn.execute_batch(SCHEMA).map_err(|e| e.to_string())?;
    conn.execute_batch(super::ai_calls::SCHEMA).map_err(|e| e.to_string())?;
    // A table made before rows were signed gets the column; its unsigned rows then refuse until set again.
    let has_mac: bool = conn
        .query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('ai_permissions') WHERE name = 'mac')", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if !has_mac {
        conn.execute_batch("ALTER TABLE ai_permissions ADD COLUMN mac TEXT NOT NULL DEFAULT ''").map_err(|e| e.to_string())?;
    }
    // The call's arguments (`redact::audit_args`), added with `ai_audit_read`.
    let has_args: bool = conn
        .query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('ai_audit_log') WHERE name = 'args')", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if !has_args {
        conn.execute_batch("ALTER TABLE ai_audit_log ADD COLUMN args TEXT NOT NULL DEFAULT ''").map_err(|e| e.to_string())?;
    }
    // The bridge request id (meta.requestId), so an error's id can be looked up with ai_audit_read.
    let has_request_id: bool = conn
        .query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('ai_audit_log') WHERE name = 'request_id')", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if !has_request_id {
        conn.execute_batch("ALTER TABLE ai_audit_log ADD COLUMN request_id TEXT").map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
