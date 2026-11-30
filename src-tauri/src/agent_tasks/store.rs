//! Agent 任务's SQLite tables in the product database: the owner's own templates, the runs (each with its report),
//! and each run's steps (the raw record). Kept: the newest 30 runs per template + site · environment, the steps
//! of the last 7 days (the owner's decision, 2026-11-29). Every text was redacted before it got here.
use rusqlite::{params, Connection, OptionalExtension};

use super::templates::Template;
use super::{Run, Stamped};

pub const KEEP_RUNS: i64 = 30;
pub const KEEP_EVENTS_MS: i64 = 7 * 24 * 3600 * 1000;
pub const MAX_TEMPLATES: i64 = 200;

const SCHEMA: &str = r#"
    CREATE TABLE IF NOT EXISTS agent_templates (
        id          TEXT PRIMARY KEY,
        payload     TEXT NOT NULL,
        updated_at  INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_runs (
        id          TEXT PRIMARY KEY,
        template_id TEXT NOT NULL,
        scope       TEXT NOT NULL,
        status      TEXT NOT NULL,
        started_at  INTEGER NOT NULL,
        payload     TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_runs_scope ON agent_runs(template_id, scope, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_runs_started ON agent_runs(started_at DESC);
    CREATE TABLE IF NOT EXISTS agent_run_events (
        run_id      TEXT NOT NULL,
        seq         INTEGER NOT NULL,
        at          INTEGER NOT NULL,
        payload     TEXT NOT NULL,
        PRIMARY KEY (run_id, seq)
    );
    CREATE TABLE IF NOT EXISTS agent_settings (
        key         TEXT PRIMARY KEY,
        value       TEXT NOT NULL
    );
"#;

pub fn apply_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(SCHEMA).map_err(|e| e.to_string())
}

fn err(e: rusqlite::Error) -> String {
    e.to_string()
}

/// site · environment as one key (the compare and the 30-run window are per template and this).
pub fn scope(site: &str, env: &str) -> String {
    format!("{site}\u{1f}{env}")
}

pub fn templates(conn: &Connection) -> Result<Vec<Template>, String> {
    let mut stmt = conn.prepare("SELECT payload FROM agent_templates ORDER BY updated_at DESC").map_err(err)?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(err)?;
    Ok(rows.flatten().filter_map(|p| serde_json::from_str(&p).ok()).collect())
}

pub fn template(conn: &Connection, id: &str) -> Result<Option<Template>, String> {
    let payload: Option<String> = conn.query_row("SELECT payload FROM agent_templates WHERE id = ?1", [id], |r| r.get(0)).optional().map_err(err)?;
    Ok(payload.and_then(|p| serde_json::from_str(&p).ok()))
}

pub fn save_template(conn: &Connection, t: &Template) -> Result<(), String> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM agent_templates WHERE id != ?1", [&t.id], |r| r.get(0)).map_err(err)?;
    if count >= MAX_TEMPLATES {
        return Err(format!("TOO_MANY_TEMPLATES: at most {MAX_TEMPLATES}"));
    }
    let payload = serde_json::to_string(t).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO agent_templates (id, payload, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(id) DO UPDATE SET payload = ?2, updated_at = ?3",
        params![t.id, payload, t.updated_at],
    )
    .map_err(err)?;
    Ok(())
}

pub fn delete_template(conn: &Connection, id: &str) -> Result<bool, String> {
    Ok(conn.execute("DELETE FROM agent_templates WHERE id = ?1", [id]).map_err(err)? > 0)
}

pub fn save_run(conn: &Connection, run: &Run) -> Result<(), String> {
    let payload = serde_json::to_string(run).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO agent_runs (id, template_id, scope, status, started_at, payload) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET status = ?4, payload = ?6",
        params![run.id, run.template_id, scope(&run.site, &run.env), run.status, run.started_at, payload],
    )
    .map_err(err)?;
    Ok(())
}

pub fn run(conn: &Connection, id: &str) -> Result<Option<Run>, String> {
    let payload: Option<String> = conn.query_row("SELECT payload FROM agent_runs WHERE id = ?1", [id], |r| r.get(0)).optional().map_err(err)?;
    Ok(payload.and_then(|p| serde_json::from_str(&p).ok()))
}

#[derive(Debug, Default, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunFilter {
    #[serde(default)]
    pub template_id: Option<String>,
    #[serde(default)]
    pub site: Option<String>,
    #[serde(default)]
    pub env: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

pub fn runs(conn: &Connection, f: &RunFilter) -> Result<Vec<Run>, String> {
    let limit = f.limit.unwrap_or(50).clamp(1, 200) as i64;
    let mut stmt = conn.prepare("SELECT payload FROM agent_runs WHERE (?1 IS NULL OR template_id = ?1) ORDER BY started_at DESC LIMIT 2000").map_err(err)?;
    let rows = stmt.query_map(params![f.template_id], |r| r.get::<_, String>(0)).map_err(err)?;
    Ok(rows
        .flatten()
        .filter_map(|p| serde_json::from_str::<Run>(&p).ok())
        .filter(|r| f.site.as_deref().is_none_or(|s| r.site == s) && f.env.as_deref().is_none_or(|e| r.env == e))
        .take(limit as usize)
        .collect())
}

/// The latest finished run (any agent) of the same template and site · environment, before `run`.
pub fn previous(conn: &Connection, run: &Run) -> Result<Option<Run>, String> {
    let mut stmt = conn
        .prepare("SELECT payload FROM agent_runs WHERE template_id = ?1 AND scope = ?2 AND id != ?3 AND started_at <= ?4 AND status IN ('done', 'partial') ORDER BY started_at DESC LIMIT 20")
        .map_err(err)?;
    let rows = stmt.query_map(params![run.template_id, scope(&run.site, &run.env), run.id, run.started_at], |r| r.get::<_, String>(0)).map_err(err)?;
    // The same target only (one pod's report is not another's previous).
    let found = rows.flatten().filter_map(|p| serde_json::from_str::<Run>(&p).ok()).find(|r| r.target == run.target && r.report.as_ref().is_some_and(|x| x.parsed));
    Ok(found)
}

pub fn delete_run(conn: &Connection, id: &str) -> Result<bool, String> {
    conn.execute("DELETE FROM agent_run_events WHERE run_id = ?1", [id]).map_err(err)?;
    Ok(conn.execute("DELETE FROM agent_runs WHERE id = ?1", [id]).map_err(err)? > 0)
}

pub fn insert_event(conn: &Connection, run_id: &str, e: &Stamped) -> Result<(), String> {
    let payload = serde_json::to_string(&e.event).map_err(|e| e.to_string())?;
    conn.execute("INSERT OR REPLACE INTO agent_run_events (run_id, seq, at, payload) VALUES (?1, ?2, ?3, ?4)", params![run_id, e.seq, e.at, payload]).map_err(err)?;
    Ok(())
}

pub fn events(conn: &Connection, run_id: &str) -> Result<Vec<Stamped>, String> {
    let mut stmt = conn.prepare("SELECT seq, at, payload FROM agent_run_events WHERE run_id = ?1 ORDER BY seq").map_err(err)?;
    let rows = stmt.query_map([run_id], |r| Ok((r.get::<_, u32>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?))).map_err(err)?;
    Ok(rows.flatten().filter_map(|(seq, at, p)| serde_json::from_str(&p).ok().map(|event| Stamped { seq, at, event })).collect())
}

/// Keeps the newest `KEEP_RUNS` runs of one template + site · environment and the steps of the last 7 days.
pub fn prune(conn: &Connection, template_id: &str, site: &str, env: &str, now: i64) -> Result<(), String> {
    let mut stmt = conn
        .prepare("SELECT id FROM agent_runs WHERE template_id = ?1 AND scope = ?2 AND status != 'running' ORDER BY started_at DESC LIMIT -1 OFFSET ?3")
        .map_err(err)?;
    let old: Vec<String> = stmt.query_map(params![template_id, scope(site, env), KEEP_RUNS], |r| r.get(0)).map_err(err)?.flatten().collect();
    for id in old {
        delete_run(conn, &id)?;
    }
    conn.execute("DELETE FROM agent_run_events WHERE at < ?1", [now - KEEP_EVENTS_MS]).map_err(err)?;
    Ok(())
}

pub fn setting(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    conn.query_row("SELECT value FROM agent_settings WHERE key = ?1", [key], |r| r.get(0)).optional().map_err(err)
}

pub fn set_setting(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute("INSERT INTO agent_settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2", params![key, value]).map_err(err)?;
    Ok(())
}

/// Runs a crash left "running": they ended with the app.
pub fn recover(conn: &Connection, active: &[String]) -> Result<(), String> {
    let mut stmt = conn.prepare("SELECT payload FROM agent_runs WHERE status = 'running'").map_err(err)?;
    let stale: Vec<Run> = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(err)?.flatten().filter_map(|p| serde_json::from_str::<Run>(&p).ok()).collect();
    for mut run in stale.into_iter().filter(|r| !active.contains(&r.id)) {
        run.status = "failed".into();
        run.error = Some("APP_CLOSED".into());
        save_run(conn, &run)?;
    }
    Ok(())
}
