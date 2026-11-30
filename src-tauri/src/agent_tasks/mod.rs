//! Agent 任务: Penguin runs the owner's own agent CLI (Claude Code or Codex, signed in on this Mac) in the
//! background on a template, read-only, and keeps its report. Not a chat: pick, run, read the report.
//!
//! Read-only is Penguin's to keep, in three places: the CLI is given only the tools of `readonly::READ_ONLY_TOOLS`
//! (the others hidden by name, its own built-in tools off); the MCP server it starts carries the run id and
//! refuses any other tool; the bridge refuses any other tool for a connection that carries a run id
//! (`ai_bridge::server`). Starting a run spends the owner's quota: only the owner starts one (UI); the AI may list
//! templates and runs and read reports (`tools`). Deleting runs and templates is the owner's alone (UI).
pub mod cli;
pub mod commands;
pub mod events;
pub mod readonly;
pub mod report;
pub mod runner;
pub mod service;
pub mod store;
pub mod templates;
pub mod tools;

#[cfg(test)]
mod runner_tests;
#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use events::Event;
use report::Report;
use templates::Target;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Agent {
    Claude,
    Codex,
    Gemini,
}

impl Agent {
    pub const ALL: [Agent; 3] = [Agent::Claude, Agent::Codex, Agent::Gemini];
    pub fn as_str(self) -> &'static str {
        match self {
            Agent::Claude => "claude",
            Agent::Codex => "codex",
            Agent::Gemini => "gemini",
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub ms: u64,
    pub tool_calls: u32,
    pub turns: Option<u64>,
    pub cost_usd: Option<f64>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
}

/// One run: what it looked at, with whom, how it ended and its report.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String,
    pub template_id: String,
    pub template_name: String,
    pub site: String,
    pub env: String,
    #[serde(default)]
    pub target: Option<Target>,
    pub agent: Agent,
    /// tasks | alert | pod | release: where it was started (the Agent 任务 page or an in-page button).
    pub origin: String,
    /// running | done | partial | failed | stopped
    pub status: String,
    pub started_at: i64,
    #[serde(default)]
    pub ended_at: Option<i64>,
    pub max_minutes: u32,
    pub max_tool_calls: u32,
    pub usage: Usage,
    /// Tool calls the CLI or Penguin refused (a write the run did not allow).
    pub denied: u32,
    #[serde(default)]
    pub report: Option<Report>,
    /// A code the page words: NOT_READY, SPAWN_FAILED, EXIT_<n>, APP_CLOSED, …
    #[serde(default)]
    pub error: Option<String>,
    /// The CLI's last stderr lines when it failed (redacted).
    #[serde(default)]
    pub error_detail: Option<String>,
}

/// An event with its place in the run.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Stamped {
    pub seq: u32,
    pub at: i64,
    pub event: Event,
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// What tool answers carry that the shared patterns miss: JSON inside a JSON string (`\"password\":\"x\"`), an env
/// pair (`{"name":"DB_PASSWORD","value":"x"}`), Lark / Feishu webhook paths, Grafana and GitHub tokens, PEM keys.
fn agent_patterns() -> &'static [(regex::Regex, &'static str)] {
    static P: LazyLock<Vec<(regex::Regex, &'static str)>> = LazyLock::new(|| {
        const KEY: &str = r"[A-Za-z0-9_\-]*(?:token|secret|password|passwd|pwd|api[_-]?key|private[_-]?key|credential|cookie|session|authorization|hmac[_-]?key|signing[_-]?key)[A-Za-z0-9_\-]*";
        [
            (format!(r#"(?i)(\\+"{KEY}\\+"\s*:\s*\\+")(?:[^"\\]|\\[^"])*"#), "${1}[redacted]"),
            (format!(r#"(?i)("name"\s*:\s*"{KEY}"\s*,\s*"value"\s*:\s*")[^"]*"#), "${1}[redacted]"),
            (format!(r#"(?i)(\\+"name\\+"\s*:\s*\\+"{KEY}\\+"\s*,\s*\\+"value\\+"\s*:\s*\\+")(?:[^"\\]|\\[^"])*"#), "${1}[redacted]"),
            (r"(/open-apis/bot/v2/hook/)[A-Za-z0-9\-]+".to_owned(), "${1}[redacted]"),
            (r"\b(?:glsa|glc|ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{8,}".to_owned(), "[redacted]"),
            (r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----".to_owned(), "[redacted]"),
        ]
        .into_iter()
        .map(|(p, with)| (regex::Regex::new(&p).expect("agent redaction pattern"), with))
        .collect()
    });
    &P
}

/// Credentials out of text before it is kept or shown (ids such as request or trace ids stay readable).
// shortcut: a bare 32+ hex or base64 token with no key beside it stays (trace ids look the same); upgrade if one is seen in a report.
pub fn redact(text: &str) -> String {
    let mut out = text.to_owned();
    for (re, with) in agent_patterns() {
        out = re.replace_all(&out, *with).into_owned();
    }
    crate::ai_bridge::redact::scrub_credentials(&out)
}

pub fn redact_value(value: &Value) -> Value {
    match value {
        Value::String(s) => Value::String(redact(s)),
        Value::Array(items) => Value::Array(items.iter().map(redact_value).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), if crate::ai_bridge::redact::secret_key(k) && !v.is_null() { Value::String(crate::ai_bridge::redact::REDACTED.into()) } else { redact_value(v) }))
                .collect(),
        ),
        other => other.clone(),
    }
}

pub fn redact_event(event: Event) -> Event {
    match event {
        Event::Step { id, tool, args } => Event::Step { id, tool, args: redact_value(&args) },
        Event::StepDone { id, ok, text } => Event::StepDone { id, ok, text: redact(&text) },
        Event::Said { text } => Event::Said { text: redact(&text) },
        Event::Final { text } => Event::Final { text: redact(&text) },
        Event::Failed { message } => Event::Failed { message: redact(&message) },
        Event::Raw { line } => Event::Raw { line: redact(&line) },
        other => other,
    }
}

// --- what the bridge saw for a run (Penguin's own record, not the agent's word) -----------------

/// For each running run: the notes on its tool calls that make the data incomplete, and the calls refused.
#[derive(Default)]
pub struct BridgeNotes {
    pub notes: Vec<String>,
    pub refused: u32,
}

static NOTES: LazyLock<Mutex<HashMap<String, BridgeNotes>>> = LazyLock::new(Default::default);

pub fn open_notes(run_id: &str) {
    NOTES.lock().unwrap_or_else(|e| e.into_inner()).insert(run_id.to_owned(), BridgeNotes::default());
}

pub fn take_notes(run_id: &str) -> BridgeNotes {
    NOTES.lock().unwrap_or_else(|e| e.into_inner()).remove(run_id).unwrap_or_default()
}

/// The bridge's record of one call made for `run_id` (only a run Penguin is running is recorded).
/// `meta` is the answer's meta (truncated, nextCursor, cache); `error` its error code.
pub fn note_call(run_id: &str, tool: &str, error: Option<&str>, meta: Option<&Value>) {
    let mut all = NOTES.lock().unwrap_or_else(|e| e.into_inner());
    let Some(notes) = all.get_mut(run_id) else { return };
    let mut add = |note: String| {
        if notes.notes.len() < 50 && !notes.notes.contains(&note) {
            notes.notes.push(note);
        }
    };
    match error {
        Some("AGENT_READ_ONLY") => {
            notes.refused += 1;
        }
        Some(code) => add(format!("{tool}：没读到（{code}）")),
        None => {
            if let Some(meta) = meta {
                if meta["truncated"] == true {
                    add(format!("{tool}：结果太长，被截断"));
                }
                if meta["nextCursor"].as_str().is_some_and(|c| !c.is_empty()) {
                    add(format!("{tool}：还有下一页没读"));
                }
                if meta["cache"] == "hit" {
                    add(format!("{tool}：用的是缓存，可能不是最新"));
                }
            }
        }
    }
}

// --- where things are -------------------------------------------------------------------------

/// The app's places, or a test's (a database file, fake CLIs, a fake launcher).
#[derive(Clone, Default)]
pub struct Ctx {
    pub db: Option<PathBuf>,
    pub bin_dirs: Option<Vec<PathBuf>>,
    pub launcher: Option<PathBuf>,
    /// The stop's grace period (5 s; tests shorter).
    pub grace: Option<std::time::Duration>,
}

impl Ctx {
    pub fn app() -> Ctx {
        #[cfg(test)]
        if let Some(ctx) = TEST_CTX.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            return ctx;
        }
        Ctx::default()
    }

    pub fn conn(&self) -> Result<rusqlite::Connection, String> {
        let conn = match &self.db {
            Some(path) => rusqlite::Connection::open(path).map_err(|e| e.to_string())?,
            None => app_conn()?,
        };
        conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(|e| e.to_string())?;
        store::apply_schema(&conn)?;
        Ok(conn)
    }

    pub fn dirs(&self) -> Vec<PathBuf> {
        self.bin_dirs.clone().unwrap_or_else(|| cli::search_dirs(crate::app_paths::home_dir().as_deref()))
    }

    pub fn launcher(&self) -> Option<PathBuf> {
        self.launcher.clone().or_else(|| crate::app_paths::home_dir().map(|h| h.join(".penguin/bin/penguin-mcp")))
    }
}

#[cfg(not(test))]
fn app_conn() -> Result<rusqlite::Connection, String> {
    crate::db::open_product_db_shared()
}

/// Tests never open the product database.
#[cfg(test)]
fn app_conn() -> Result<rusqlite::Connection, String> {
    Err("tests never open the product database".into())
}

#[cfg(test)]
pub static TEST_CTX: Mutex<Option<Ctx>> = Mutex::new(None);

pub fn register_ai_tools() {
    tools::register();
}
