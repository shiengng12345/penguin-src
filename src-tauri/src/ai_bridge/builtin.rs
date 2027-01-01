//! The bridge's own tools: the tool index (`penguin_tools`) and the AI's permissions (read, never written).
use std::time::Duration;

use serde_json::{json, Value};

use super::{authorize, catalog, permissions, registry, store, BridgeError, ConfirmSummary, FnTool};

pub(crate) const READ_PERMISSIONS: super::Capability = crate::capability!(ai, read_permissions, Allow);
/// Its own switch: reading what the AI did (targets, arguments) is not reading what it may do.
pub(crate) const READ_AUDIT: super::Capability = crate::capability!(ai, read_audit, Allow);

pub(crate) fn register() {
    // Same capability as ai_permissions_read: the index shows each tool's current permission, so one owner
    // switch governs both (a separate row would let a Deny on reading permissions be read around).
    super::register_tool(
        catalog::INDEX_TOOL,
        READ_PERMISSIONS,
        FnTool {
            description: "Start here: the index of Penguin's tools, grouped by module. Per module: purpose, environment (remote / remote read only / local) and entry tools; per tool: one-line summary, read or write, permission id with its current permission (allow / ask / deny, site overrides), whether it needs a site / env, example arguments and typical next tools. Filter with module and query.",
            schema: || {
                json!({
                    "type": "object",
                    "properties": {
                        "module": { "type": "string", "maxLength": 32, "description": "Only this module, e.g. sls, grafana, argocd, vault, jenkins, broker, client, rest, sites, settings, ops, ai. All modules when omitted." },
                        "query": { "type": "string", "maxLength": 200, "description": "Words that must all appear (case-insensitive) in a tool's name, description or module, e.g. \"logs error\"." }
                    },
                    "additionalProperties": false
                })
            },
            ui_command: "ai_permissions_list",
            example: || json!({ "module": "sls" }),
            mcp_name: None,
            timeout: Duration::from_secs(10),
            run: |args: Value| {
                Box::pin(async move {
                    let summary = ConfirmSummary {
                        title: "读取 Penguin 工具目录".into(),
                        target: "Penguin".into(),
                        operation: "read the tool index".into(),
                        ..Default::default()
                    };
                    authorize(&READ_PERMISSIONS, None, None, summary).await?;
                    registry::ensure_registered();
                    let rows = store::open()
                        .and_then(|conn| permissions::list(&conn))
                        .map_err(BridgeError::failed)?;
                    Ok(catalog::index(&rows, args["module"].as_str(), args["query"].as_str()))
                })
            },
        },
    );
    super::register_tool(
        "ai_permissions_read",
        READ_PERMISSIONS,
        FnTool {
            description: "Read what Penguin lets the AI do: every operation with its permission (deny / ask / allow) and per-site overrides. Read only: permissions can be changed only by the owner in Penguin Settings > AI permissions.",
            schema: || json!({ "type": "object", "properties": {}, "additionalProperties": false }),
            ui_command: "ai_permissions_list",
            example: || json!({}),
            mcp_name: None,
            timeout: Duration::from_secs(10),
            run: |_args: Value| {
                Box::pin(async move {
                    let summary = ConfirmSummary {
                        title: "读取 AI 权限".into(),
                        target: "Penguin".into(),
                        operation: "read AI permissions".into(),
                        ..Default::default()
                    };
                    authorize(&READ_PERMISSIONS, None, None, summary).await?;
                    registry::ensure_registered();
                    let rows = store::open()
                        .and_then(|conn| permissions::list(&conn))
                        .map_err(BridgeError::failed)?;
                    serde_json::to_value(rows).map_err(|e| BridgeError::internal(e.to_string()))
                })
            },
        },
    );
    super::register_tool(
        "ai_audit_read",
        READ_AUDIT,
        FnTool {
            description: "Read the AI's own recent calls from Penguin's AI activity log, newest first: tool, time, client, decision (allowed / approved / denied / rejected / ...), outcome, error code, duration, target and arguments (a read's values with secret-looking text redacted; a write's argument names only). Never a secret value. Each row has the requestId its answer or error carried. Filter by since, tool, outcome or requestId; page with cursor.",
            schema: || {
                json!({
                    "type": "object",
                    "properties": {
                        "since": { "type": "integer", "minimum": 0, "description": "Only calls at or after this time, unix milliseconds." },
                        "tool": { "type": "string", "pattern": "^[a-z0-9_]{1,64}$", "description": "Only calls of this tool, e.g. sls_logs." },
                        "outcome": { "type": "string", "enum": ["ok", "refused", "failed", "cancelled", "pending"], "description": "ok: ran and finished; refused: stopped before it ran (deny, owner rejected, no answer, a gate or a down service); failed: ran or was called wrongly and failed; cancelled; pending: still running." },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 200, "description": "Most calls to return, 1-200 (default 50)." },
                        "cursor": { "type": "string", "pattern": "^a-[0-9]{1,19}$", "description": "The nextCursor of the previous page, to read older calls." },
                        "requestId": { "type": "string", "minLength": 1, "maxLength": 64, "description": "Only the call with this requestId (an answer's or error's meta.requestId)." }
                    },
                    "additionalProperties": false
                })
            },
            ui_command: "ai_audit_list",
            example: || json!({ "outcome": "refused", "limit": 20 }),
            mcp_name: None,
            timeout: Duration::from_secs(10),
            run: |args: Value| {
                Box::pin(async move {
                    let summary = ConfirmSummary {
                        title: "读取 AI 活动记录".into(),
                        target: "Penguin".into(),
                        operation: "read the AI activity log".into(),
                        ..Default::default()
                    };
                    authorize(&READ_AUDIT, None, None, summary).await?;
                    let query: super::audit::AiQuery = serde_json::from_value(args).map_err(|e| BridgeError::invalid(e.to_string()))?;
                    store::open().and_then(|conn| super::audit::read_for_ai(&conn, &query)).map_err(BridgeError::failed)
                })
            },
        },
    );
}
