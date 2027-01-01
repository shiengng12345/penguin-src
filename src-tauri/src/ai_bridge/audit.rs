//! `ai_audit_log`: one row per AI call. Never a secret value: the payload is
//! kept as its key shape only, the diff is not kept, free text is scrubbed.
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use super::{redact, CallContext, Capability, ConfirmSummary};

const KEEP_ROWS: i64 = 20_000;
/// Capabilities whose dialog and row keep the operation text whole, not its first 200 characters: it is the list of
/// what was asked, and under Allow no dialog showed it (`vault_read_values` names every key there). Their target
/// (place · Vault · mount/path) is kept whole too, credentials scrubbed but long runs left: a path is not a secret.
pub(crate) const WHOLE_OPERATION: &[&str] = &["vault.reveal_values"];
/// Room for that tool's most: 50 key names of 512 characters (a target holds at most a 1,024-character path).
pub(crate) const WHOLE_OPERATION_CHARS: usize = 32 * 1024;
/// Decisions that let a call run (`owner`: the owner did it in the app). The page tells the rest apart from them.
const QUIET: &str = "'allowed','allowed_remembered','approved','owner'";
/// Stopped before it ran: by the owner, a permission, no answer in time, the app gate or a down service, an import in progress.
/// (Such a call ends with the outcome `error` too: it is told apart by its decision.)
const REFUSED: &str = "decision IN ('rejected','denied','timed_out','unavailable','blocked_gate','importing')";
/// It ran, or was called wrongly, and failed.
const FAILED: &str = "(decision IN ('error','invalid') OR (COALESCE(outcome, '') = 'error' AND decision NOT IN ('rejected','denied','timed_out','unavailable','blocked_gate','importing')))";

pub(crate) struct Row {
    pub at: i64,
    pub client: String,
    pub tool: String,
    pub capability: String,
    pub site: Option<String>,
    pub env: Option<String>,
    pub title: String,
    pub target: String,
    pub operation: String,
    pub payload_shape: String,
    /// The call's arguments (`redact::audit_args`): a read's values scrubbed, a write's keys only.
    pub args: String,
    pub ai_reason: Option<String>,
    pub decision: &'static str,
    pub error_code: Option<String>,
    pub duration_ms: i64,
    pub request_id: Option<String>,
}

impl Row {
    pub(crate) fn start(ctx: &CallContext, cap: &Capability, site: Option<&str>, env: Option<&str>, summary: &ConfirmSummary) -> Row {
        Row {
            at: super::store::now_ms(),
            client: redact::scrub_text(&ctx.client),
            tool: ctx.tool.to_string(),
            capability: cap.id(),
            site: site.map(str::to_owned),
            env: env.map(str::to_owned),
            title: redact::scrub_text(&summary.title),
            target: if WHOLE_OPERATION.contains(&cap.id().as_str()) { redact::scrub_credentials(&summary.target) } else { redact::scrub_text(&summary.target) },
            // Already bounded (`authorize`): scrubbed with no second cut, so a `WHOLE_OPERATION` list stays whole.
            operation: redact::scrub_all(&summary.operation),
            payload_shape: redact::shape(&summary.payload_preview),
            args: super::TRACE.try_with(|t| t.args.clone()).unwrap_or_default(),
            ai_reason: summary.ai_reason.as_deref().or(ctx.reason.as_deref()).map(redact::scrub_text),
            decision: "pending",
            error_code: None,
            duration_ms: 0,
            request_id: super::REQUEST_ID.try_with(Clone::clone).ok(),
        }
    }
}

pub(crate) fn insert(conn: &Connection, row: &Row) -> Result<i64, String> {
    conn.execute(
        "INSERT INTO ai_audit_log (at, client, tool, capability, site, env, title, target, operation, payload_shape, ai_reason, decision, error_code, duration_ms, args, request_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
        params![
            row.at, row.client, row.tool, row.capability, row.site, row.env, row.title, row.target,
            row.operation, row.payload_shape, row.ai_reason, row.decision, row.error_code, row.duration_ms, row.args, row.request_id
        ],
    )
    .map_err(|e| e.to_string())?;
    let id = conn.last_insert_rowid();
    // Bounded: the oldest rows go once the log is long.
    if id % 500 == 0 {
        conn.execute("DELETE FROM ai_audit_log WHERE id <= ?1", params![id - KEEP_ROWS])
            .map_err(|e| e.to_string())?;
    }
    Ok(id)
}

/// A second ask of the same call joins its row `id`: its place and target are added; a refusal takes the decision.
pub(crate) fn also(conn: &Connection, id: i64, row: &Row) -> Result<(), String> {
    let place = match (&row.site, &row.env) {
        (Some(s), Some(e)) => format!(" ({s} × {e})"),
        (Some(s), None) => format!(" ({s})"),
        _ => String::new(),
    };
    // A refusal, or the owner's approval, says more than an allow by rule: it takes the row's decision.
    let telling = !matches!(row.decision, "allowed" | "allowed_remembered" | "owner");
    conn.execute(
        "UPDATE ai_audit_log SET target = target || ' + ' || ?2,
             decision = CASE WHEN ?3 AND decision NOT IN ('rejected','denied','timed_out','unavailable','blocked_gate','importing') THEN ?4 ELSE decision END,
             error_code = COALESCE(?5, error_code)
         WHERE id = ?1",
        params![id, format!("{}{place}", row.target), telling, row.decision, row.error_code],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

pub(crate) fn finish(conn: &Connection, id: i64, outcome: &str, error_code: Option<&str>, duration_ms: i64) -> Result<(), String> {
    conn.execute(
        "UPDATE ai_audit_log SET outcome = ?2, error_code = COALESCE(?3, error_code), duration_ms = ?4 WHERE id = ?1",
        params![id, outcome, error_code, duration_ms],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Query {
    pub limit: Option<i64>,
    pub offset: Option<i64>,
    /// Only refusals (denied, rejected, timed out, gate, invalid, errors).
    pub problems_only: Option<bool>,
    /// `refused`: stopped before it ran. `failed`: it ran, or was called wrongly, and failed.
    pub kind: Option<String>,
    pub module: Option<String>,
    pub text: Option<String>,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Entry {
    pub id: i64,
    pub at: i64,
    pub client: String,
    pub tool: String,
    pub capability: String,
    pub site: Option<String>,
    pub env: Option<String>,
    pub title: String,
    pub target: String,
    pub operation: String,
    pub payload_shape: String,
    pub ai_reason: Option<String>,
    pub decision: String,
    pub outcome: Option<String>,
    pub error_code: Option<String>,
    pub duration_ms: Option<i64>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Page {
    pub entries: Vec<Entry>,
    pub limit: i64,
    pub offset: i64,
    pub total: i64,
}

pub(crate) fn list(conn: &Connection, q: &Query) -> Result<Page, String> {
    let limit = q.limit.unwrap_or(50).clamp(1, 500);
    let offset = q.offset.unwrap_or(0).max(0);
    let mut filters = Vec::<String>::new();
    let mut args = Vec::<rusqlite::types::Value>::new();
    if q.problems_only == Some(true) {
        filters.push(format!("(decision NOT IN ({QUIET}) OR outcome = 'error')"));
    }
    match q.kind.as_deref() {
        None | Some("") => {}
        Some("refused") => filters.push(REFUSED.into()),
        Some("failed") => filters.push(FAILED.into()),
        Some(other) => return Err(format!("Unknown kind {other}")),
    }
    if let Some(module) = q.module.as_deref().filter(|m| !m.is_empty()) {
        args.push(format!("{module}.%").into());
        filters.push(format!("capability LIKE ?{}", args.len()));
    }
    if let Some(text) = q.text.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        let like = format!("%{}%", text.replace('%', "\\%").replace('_', "\\_"));
        args.push(like.into());
        let n = args.len();
        filters.push(format!("(tool LIKE ?{n} ESCAPE '\\' OR title LIKE ?{n} ESCAPE '\\' OR target LIKE ?{n} ESCAPE '\\' OR client LIKE ?{n} ESCAPE '\\')"));
    }
    let clause = if filters.is_empty() { String::new() } else { format!("WHERE {}", filters.join(" AND ")) };
    let total: i64 = conn
        .query_row(&format!("SELECT COUNT(*) FROM ai_audit_log {clause}"), rusqlite::params_from_iter(args.iter()), |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let sql = format!(
        "SELECT id, at, client, tool, capability, site, env, title, target, operation, payload_shape, ai_reason, decision, outcome, error_code, duration_ms
         FROM ai_audit_log {clause} ORDER BY id DESC LIMIT {limit} OFFSET {offset}"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let entries = stmt
        .query_map(rusqlite::params_from_iter(args.iter()), |r| {
            Ok(Entry {
                id: r.get(0)?,
                at: r.get(1)?,
                client: r.get(2)?,
                tool: r.get(3)?,
                capability: r.get(4)?,
                site: r.get(5)?,
                env: r.get(6)?,
                title: r.get(7)?,
                target: r.get(8)?,
                operation: r.get(9)?,
                payload_shape: r.get(10)?,
                ai_reason: r.get(11)?,
                decision: r.get(12)?,
                outcome: r.get(13)?,
                error_code: r.get(14)?,
                duration_ms: r.get(15)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(Page { entries, limit, offset, total })
}

/// `ai_audit_read`: the AI's own recent calls, newest first. `cursor` is the `nextCursor` of the previous page.
#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AiQuery {
    pub since: Option<i64>,
    pub tool: Option<String>,
    pub outcome: Option<String>,
    pub limit: Option<i64>,
    pub cursor: Option<String>,
    /// The `meta.requestId` (or an error's) of one call.
    pub request_id: Option<String>,
}

/// What `ai_audit_read` may read of the log: no confirm payload, no diff, every text column scrubbed again.
pub(crate) fn read_for_ai(conn: &Connection, q: &AiQuery) -> Result<serde_json::Value, String> {
    let limit = q.limit.unwrap_or(50).clamp(1, 200);
    // The AI's calls only: not the owner's own actions, not Lark chat commands.
    let mut filters = vec!["decision <> 'owner'".to_owned(), "title NOT LIKE 'Lark 命令%'".to_owned()];
    let mut args = Vec::<rusqlite::types::Value>::new();
    let mut arg = |filters: &mut Vec<String>, sql: &str, value: rusqlite::types::Value| {
        args.push(value);
        filters.push(sql.replace('?', &format!("?{}", args.len())));
    };
    if let Some(since) = q.since {
        arg(&mut filters, "at >= ?", since.into());
    }
    if let Some(tool) = q.tool.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        arg(&mut filters, "tool = ?", tool.to_owned().into());
    }
    if let Some(id) = q.request_id.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        arg(&mut filters, "request_id = ?", id.to_owned().into());
    }
    match q.outcome.as_deref() {
        None | Some("") => {}
        Some("ok") => filters.push("outcome = 'ok'".into()),
        Some("refused") => filters.push(REFUSED.into()),
        Some("failed") => filters.push(FAILED.into()),
        Some("cancelled") => filters.push("outcome = 'cancelled'".into()),
        Some("pending") => filters.push("outcome IS NULL".into()),
        Some(other) => return Err(format!("unknown outcome {other}: ok, refused, failed, cancelled or pending")),
    }
    if let Some(cursor) = q.cursor.as_deref().filter(|c| !c.is_empty()) {
        let before: i64 = cursor.strip_prefix("a-").and_then(|n| n.parse().ok()).ok_or("cursor must be a nextCursor from ai_audit_read")?;
        arg(&mut filters, "id < ?", before.into());
    }
    let clause = if filters.is_empty() { String::new() } else { format!("WHERE {}", filters.join(" AND ")) };
    let sql = format!(
        "SELECT id, at, client, tool, capability, site, env, target, args, decision, outcome, error_code, duration_ms, request_id
         FROM ai_audit_log {clause} ORDER BY id DESC LIMIT {}",
        limit + 1
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query_map(rusqlite::params_from_iter(args.iter()), |r| {
            let text = |i: usize| r.get::<_, Option<String>>(i).map(|t| t.map(|t| redact::scrub_text(&t)));
            let args_text: String = r.get(8)?;
            // Stored scrubbed; scrubbed again on the way out (a row written before a pattern was added).
            let args_value = match serde_json::from_str::<serde_json::Value>(&args_text) {
                Ok(value) => redact::scrub_json(&value),
                Err(_) => serde_json::Value::String(redact::scrub_text(&args_text)),
            };
            Ok((
                r.get::<_, i64>(0)?,
                serde_json::json!({
                    "id": r.get::<_, i64>(0)?,
                    "at": r.get::<_, i64>(1)?,
                    "client": text(2)?,
                    "tool": r.get::<_, String>(3)?,
                    "capability": r.get::<_, String>(4)?,
                    "site": r.get::<_, Option<String>>(5)?,
                    "env": r.get::<_, Option<String>>(6)?,
                    "target": text(7)?,
                    "args": args_value,
                    "decision": r.get::<_, String>(9)?,
                    "outcome": r.get::<_, Option<String>>(10)?,
                    "errorCode": r.get::<_, Option<String>>(11)?,
                    "durationMs": r.get::<_, Option<i64>>(12)?,
                    "requestId": r.get::<_, Option<String>>(13)?,
                }),
            ))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    let more = rows.len() as i64 > limit;
    rows.truncate(limit as usize);
    let next = if more { rows.last().map(|(id, _)| format!("a-{id}")) } else { None };
    Ok(serde_json::json!({
        "entries": rows.into_iter().map(|(_, v)| v).collect::<Vec<_>>(),
        "nextCursor": next,
    }))
}

#[derive(Serialize, Debug, Default, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HourCount {
    pub total: i64,
    /// Those of them that did not go through (refused or failed).
    pub problems: i64,
}

#[derive(Serialize, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Summary {
    pub total: i64,
    /// Ran and finished.
    pub done: i64,
    /// The owner said no in the confirm dialog.
    pub rejected: i64,
    /// Stopped by a rule before it ran: a permission, no answer in time, the app gate or a down service, an import in progress.
    pub blocked: i64,
    /// Ran, or was called wrongly, and failed.
    pub failed: i64,
    /// One entry per hour from `since`.
    pub hours: Vec<HourCount>,
}

/// What the AI did in the 24 hours from `since` (the owner's local midnight, in milliseconds): counts only.
pub(crate) fn summary(conn: &Connection, since: i64) -> Result<Summary, String> {
    let mut out = Summary { hours: vec![HourCount::default(); 24], ..Default::default() };
    let sql = format!(
        "SELECT (at - ?1) / 3600000, COUNT(*),
                COALESCE(SUM(decision IN ({QUIET}) AND COALESCE(outcome, '') = 'ok'), 0),
                COALESCE(SUM(decision = 'rejected'), 0),
                COALESCE(SUM({REFUSED} AND decision <> 'rejected'), 0),
                COALESCE(SUM({FAILED}), 0)
         FROM ai_audit_log WHERE at >= ?1 AND at < ?1 + 86400000 GROUP BY 1"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![since], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, i64>(4)?, r.get::<_, i64>(5)?)))
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (hour, total, done, rejected, blocked, failed) = row.map_err(|e| e.to_string())?;
        out.total += total;
        out.done += done;
        out.rejected += rejected;
        out.blocked += blocked;
        out.failed += failed;
        if let Some(slot) = usize::try_from(hour).ok().and_then(|h| out.hours.get_mut(h)) {
            *slot = HourCount { total, problems: rejected + blocked + failed };
        }
    }
    Ok(out)
}
